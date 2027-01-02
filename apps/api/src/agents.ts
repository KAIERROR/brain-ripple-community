import { createHash, randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { sql } from 'kysely';
import { templates } from '@brain-ripple/agent-templates';
import {
  agentAvatar, agentAvatars, agentCreate, agentDetail, agentKind, agentList, agentPositionUpdate, agentRecord, agentTemplateList, agentUpdate,
  d1ReviewDecision, defaultAvatarFor, fallbackModel, modelPreference, d1ReviewGroupKey, d1ReviewList, d1ReviewPaths, d1ReviewRecord, grantRefusalMessages, groupCreate, groupList, groupRecord,
  agentNameReserved, agentNameReservedMessage,
} from '@brain-ripple/contracts/agents';
import type {
  Agent, AgentAvatar, D1Review, D1ReviewRemedy, FallbackModel, ReasoningEffort, UseExclusion, UseGrant,
} from '@brain-ripple/contracts/agents';
import { tierAtLeast, tiers } from '@brain-ripple/contracts/members';
import type { Tier } from '@brain-ripple/contracts/members';
import { meView } from '@brain-ripple/contracts/auth';
import type { Message } from '@brain-ripple/contracts/chat';
import { UserId } from '@brain-ripple/contracts';
import { z } from 'zod';
import type { Audit } from './audit-port.ts';
import { AuthzUnavailable, higherLevel, unavailableReason, useLevels } from './authz.ts';
import type { GrantTuple, UseLevel } from './authz.ts';
import { AgentMarkCleared } from './authz-sync.ts';
import type { AuthzSync } from './authz-sync.ts';
import { refusePromptWhileComputerUse, refuseWhileComputerUse } from './computer-use-guard.ts';
import { planD1 } from './d1-migration.ts';
import type { D1Decided } from './d1-migration.ts';
import { withSession } from './db.ts';
import type { DbSession, DbTransaction, openDb } from './db.ts';
import { ApiError, readBody } from './http.ts';
import { tierNames } from './tier-names.ts';
import { isWorkspaceAdmin, lockMembership, requireWorkspaceAdmin } from './members.ts';
import type { TierChanges } from './members.ts';
import type { RateLimiter } from './rate-limit.ts';
import { assertInstructionsFit } from './skills.ts';
import { saysTakenOver } from './takeover-lines.ts';
import { changesWork } from './work-claims.ts';

type Db = ReturnType<typeof openDb>;

// Agent mention token in message bodies: @[名稱](agt_xxx). Same shape as user mentions (contracts/chat).
export const agentMentionPattern = /@\[([^\]\n]{1,80})\]\((agt_[A-Za-z0-9_-]{1,64})\)/g;
export const hiddenAgentMention = '@Agent';
export const agentIdMention = (agentId: string) => '@[Agent](' + agentId + ')';

const looseMention = /@\s*[[［]([\s\S]{0,80}?)[\]］]\s*[(（]\s*(agt_[A-Za-z0-9_-]{1,64})\s*[)）]/giu;
const bareAgentId = /\bagt_[A-Za-z0-9_-]{1,64}\b/giu;
const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** Spaces and line breaks evened out to one space. */
const flatten = (text: string) => text.replace(/\s+/gu, ' ').trim();

/** The Agents a text refers to (mentions in any spelling, bare ids) and the names its mentions give them. */
export function agentRefs(texts: Iterable<string>) {
  const ids = new Set<string>();
  const names = new Map<string, Set<string>>();
  for (const text of texts) {
    for (const match of text.matchAll(looseMention)) {
      const [, name, id] = match;
      if (!id) continue;
      ids.add(id);
      if (flatten(name)) names.set(id, (names.get(id) ?? new Set()).add(flatten(name)));
    }
    for (const match of text.matchAll(bareAgentId)) ids.add(match[0]);
  }
  return { ids, names };
}

/** The names worth looking for, longest first: one too short to tell from ordinary words is left out. */
const findableNames = (names: Iterable<string>) => [...new Set([...names].map(flatten).filter((name) => name.length >= 2
  && name.toLowerCase() !== 'agent' && !(name.length < 3 && /^[\x20-\x7e]+$/u.test(name))))].sort((a, b) => b.length - a.length);
// Only Latin letters and digits count as the word around it: Chinese text runs straight into names (「請Ben 助理看」).
const latin = /[A-Za-z0-9_]/u;
/** A name as whole words; `gap` is what may stand between two of them. */
const wordPattern = (name: string, gap: string) => (latin.test(name.at(0) ?? '') ? '(?<![A-Za-z0-9_])' : '')
  + name.split(' ').map(escapeRegExp).join(gap) + (latin.test(name.at(-1) ?? '') ? '(?![A-Za-z0-9_])' : '');

/**
 * Hides every Agent the reader cannot use (`visible` holds those they can): mentions in any spelling and bare ids
 * become @Agent, and so do the given display names wherever they appear, with any spacing or line breaks (fail
 * closed: a visible Agent with the same name is hidden in plain text too). Names shorter than 2 characters are left
 * alone.
 */
export function redactAgents(text: string, visible: ReadonlySet<string>, hiddenNames: Iterable<string> = []) {
  const own = [...text.matchAll(looseMention)].flatMap(([, name, id]) => id && !visible.has(id) && name ? [name] : []);
  const names = findableNames([...hiddenNames, ...own]);
  const namePattern = names.length === 0 ? null : new RegExp(names.map((name) => wordPattern(name, '\\s*')).join('|'), 'giu');
  // Hidden mentions and ids become a mark first and @Agent only at the end, so the name pass never touches them.
  const mark = '\uE003';
  const hideRest = (part: string) => {
    const out = part.replace(bareAgentId, (id) => visible.has(id) ? id : mark);
    return namePattern ? out.replace(namePattern, mark) : out;
  };
  // Visible mentions stay a mention (set aside so the name pass cannot break the token), with whatever their name
  // part says of hidden Agents hidden too.
  const kept: string[] = [];
  const out = text.replace(looseMention, (_token, name: string, id: string) => {
    if (!visible.has(id)) return mark;
    kept.push('@[' + hideRest(name) + '](' + id + ')');
    return '\uE000' + '\uE002'.repeat(kept.length - 1) + '\uE001';
  });
  return hideRest(out).replace(/\uE000(\uE002*)\uE001/g, (_token, count: string) => kept[count.length] ?? '')
    .replaceAll(mark, hiddenAgentMention);
}

/**
 * `text` with `change` made to it piece by piece: each line on its own, and in a line that is one JSON object (a tool
 * call's input) the lines of each value, never a field's name. Finding ids and hiding them both go through here, so
 * neither sees a piece the other does not. A line JSON would not write back the same (a field given twice, a very large
 * number, 1.0, extra spaces) is ordinary text, so nothing in it changes but what `change` changes.
 */
function changeParts(text: string, change: (part: string) => string) {
  const eachLine = (value: string) => value.split('\n').map(change).join('\n');
  return text.split('\n').map((line) => {
    if (!line.startsWith('{')) return change(line);
    try {
      if (JSON.stringify(JSON.parse(line)) !== line) return change(line);
      return JSON.stringify(JSON.parse(line, (_field, value: unknown) => typeof value === 'string' ? eachLine(value) : value));
    } catch {
      return change(line); // not JSON, or nested too deep to walk
    }
  }).join('\n');
}

/** The Agent ids in a text a person decides on, found where hideAgentsOnly looks. What a mention calls its Agent is no name. */
export function agentIdsIn(texts: Iterable<string>) {
  const ids = new Set<string>();
  for (const text of texts) {
    changeParts(text, (part) => {
      for (const [id] of part.matchAll(bareAgentId)) ids.add(id);
      return part;
    });
  }
  return ids;
}

/**
 * For a text a person decides on (an approval card, its message in the chat): only the ids of Agents outside `visible`
 * and the real names of the `hidden` ones (id to name) become `mark`. Every other character stays, or the person would
 * approve words other than the ones that run. One pass, so what it wrote is never read again.
 */
export function hideAgentsOnly(text: string, visible: ReadonlySet<string>, hidden: ReadonlyMap<string, string>,
  mark = hiddenAgentMention) {
  const pattern = new RegExp([
    ...[...hidden].map(([id, name]) => escapeRegExp('@[' + name + '](' + id + ')')),
    '@\\[Agent\\]\\((' + bareAgentId.source + ')\\)',
    '(' + bareAgentId.source + ')',
    // Within a line only: \s would also take U+2028 and the like.
    ...findableNames(hidden.values()).map((name) => wordPattern(name, '[ \\t\\u3000]*')),
  ].join('|'), 'giu');
  return changeParts(text, (part) => part.replace(pattern, (found, mentioned?: string, bare?: string) => {
    const id = mentioned ?? bare;
    return id !== undefined && visible.has(id) ? found : mark;
  }));
}

const withCurrentName = (names: ReadonlyMap<string, string>) => (token: string, id: string) => {
  const name = names.get(id)?.replace(/[\]\n]/g, '').slice(0, 80);
  return name ? '@[' + name + '](' + id + ')' : token;
};

export function currentAgentNames(text: string, names: ReadonlyMap<string, string>) {
  // Only the server's own id-only mentions (agentIdMention): a mention a person typed keeps the words they wrote.
  return text.replace(/@\[Agent\]\((agt_[A-Za-z0-9_-]{1,64})\)/g, withCurrentName(names));
}

/** The same for the one mention a text opens with: further in, the words are the Agent's own. */
export function openingAgentName(text: string, names: ReadonlyMap<string, string>) {
  return text.replace(/^@\[Agent\]\((agt_[A-Za-z0-9_-]{1,64})\)/, withCurrentName(names));
}

const iso = (value: Date | string) => new Date(value).toISOString();
const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

interface AgentRow {
  id: string; tenant_id: string; kind: 'staff' | 'personal' | 'team'; name: string; owner_id: string;
  system_prompt: string; runtime: 'bridge' | 'cloud'; model: unknown; scope: unknown; capability: unknown;
  home_channel_id: string | null; status: 'idle' | 'busy' | 'waiting' | 'stopped'; template_id: string | null;
  created_at: Date; updated_at: Date; open_to_outer: boolean; guest_ask: boolean;
  position_tier: Tier | null; channel_scope_id: string | null;
  reasoning_effort: ReasoningEffort | null; fallback_models: unknown;
  avatar: string | null;
  title: string | null;
  // Whether other people's Agents may ask this one (migration 119).
  accept_agent_questions: boolean;
}

export async function tenantRole(tx: DbTransaction, session: DbSession) {
  const row = await tx.selectFrom('member').select('role').where('organizationId', '=', session.tenantId)
    .where('userId', '=', session.userId).executeTakeFirst();
  return row?.role ?? null;
}

// ---- Use levels ------------------------------------------------------------------

export async function unsyncedAmong(tx: DbTransaction, ids: string[]) {
  const waiting: string[] = [];
  for (let from = 0; from < ids.length; from += 500) {
    const rows = (await sql<{ id: string }>`select br_authz_unsynced_agents(${ids.slice(from, from + 500)}::text[]) as id`
      .execute(tx)).rows;
    for (const row of rows) waiting.push(row.id);
  }
  return waiting;
}

export class AgentAccess {
  readonly sync: AuthzSync;

  constructor(sync: AuthzSync) {
    this.sync = sync;
  }

  async currentTier(tx: DbTransaction) {
    return (await sql<{ tier: Tier | null }>`select br_tier() as tier`.execute(tx)).rows.at(0)?.tier ?? null;
  }

  /** Team agents the caller may use, with their level. Empty when OpenFGA cannot answer. */
  private async teamLevels(tx: DbTransaction, session: DbSession) {
    const levels = new Map<string, UseLevel>();
    try {
      const answers = await Promise.all(useLevels.map(async (level) =>
        [level, await this.sync.authz.listUsableAgents(session.tenantId, session.userId, level)] as const));
      for (const [level, ids] of answers) for (const id of ids) levels.set(id, higherLevel(levels.get(id) ?? null, level) ?? level);
    } catch {
      return new Map<string, UseLevel>();
    }
    // Read after OpenFGA answered: any change not yet confirmed there hides the affected agents.
    for (const id of await unsyncedAmong(tx, [...levels.keys()])) levels.delete(id);
    return levels;
  }

  /** Every agent the caller may use (own 幕僚 and personal agents, permitted team agents) with my_use. */
  async usable(tx: DbTransaction, session: DbSession, kind?: Agent['kind']): Promise<Agent[]> {
    const rows = (await sql<AgentRow>`select * from agents where tenant_id = ${session.tenantId}
      ${kind ? sql`and kind = ${kind}` : sql``} order by kind, lower(name), id`.execute(tx)).rows;
    const tier = await this.currentTier(tx);
    if (!tier) return [];
    const team = rows.some((row) => row.kind === 'team') ? await this.teamLevels(tx, session) : new Map<string, UseLevel>();
    const items: Agent[] = [];
    for (const row of rows) {
      const level = this.localLevel(row, session, tier) ?? team.get(row.id) ?? null;
      if (level) items.push(toAgent(row, level));
    }
    return items;
  }

  /** The caller's level on one agent, or null when it must look nonexistent. Fails closed when unsure. */
  async levelOf(tx: DbTransaction, session: DbSession, agentId: string): Promise<{ row: AgentRow; level: UseLevel } | null> {
    try {
      return await this.confirmedLevelOf(tx, session, agentId);
    } catch (error) {
      if (error instanceof AuthzUnavailable) return null;
      throw error;
    }
  }

  async confirmedLevelOf(tx: DbTransaction, session: DbSession, agentId: string): Promise<{ row: AgentRow; level: UseLevel } | null> {
    const row = (await sql<AgentRow>`select * from agents where tenant_id = ${session.tenantId} and id = ${agentId}`
      .execute(tx)).rows.at(0);
    if (!row) return null;
    const tier = await this.currentTier(tx);
    if (!tier) return null;
    const local = this.localLevel(row, session, tier);
    if (local) return { row, level: local };
    if (row.kind !== 'team') return null;
    let level: UseLevel | null;
    try {
      level = await this.sync.authz.useLevel(session.tenantId, session.userId, agentId);
    } catch (error) {
      throw new AuthzUnavailable(unavailableReason(error));
    }
    if ((await unsyncedAmong(tx, [agentId])).length > 0) throw new AuthzUnavailable('unsynced');
    return level ? { row, level } : null;
  }

  async hiddenNames(tx: DbTransaction, session: DbSession, refs: ReturnType<typeof agentRefs>, visible: ReadonlySet<string>) {
    const hidden = [...refs.ids].filter((id) => !visible.has(id));
    if (hidden.length === 0) return [];
    return (await sql<{ name: string }>`select name from agents where tenant_id = ${session.tenantId}
      and id = any(${hidden}::text[])`.execute(tx)).rows.map((row) => row.name);
  }

  /**
   * The real names of the Agents among `ids` that are not `visible`, by id. Read by br_a2a_target, as the name of an Agent
   * that speaks in a channel is: these names are only looked for, never sent.
   */
  async hiddenAgents(tx: DbTransaction, ids: Iterable<string>, visible: ReadonlySet<string>) {
    const hidden = [...ids].filter((id) => !visible.has(id));
    if (hidden.length === 0) return new Map<string, string>();
    return new Map((await sql<{ id: string; name: string }>`select a.id, a.name
      from unnest(${hidden}::text[]) as wanted(id) cross join lateral br_a2a_target(wanted.id) a`.execute(tx)).rows
      .map((row) => [row.id, row.name]));
  }

  /** Ids among `ids` the caller may use. */
  async visibleIds(tx: DbTransaction, session: DbSession, ids: readonly string[]) {
    return new Set((await this.visibleNames(tx, session, ids)).keys());
  }

  async visibleNames(tx: DbTransaction, session: DbSession, ids: readonly string[]) {
    if (ids.length === 0) return new Map<string, string>();
    const usable = await this.usable(tx, session);
    const wanted = new Set(ids);
    return new Map(usable.filter((agent) => wanted.has(agent.id)).map((agent) => [agent.id, agent.name]));
  }

  /** Render channel messages for one reader. Only authorized readers receive rich Agent summaries. */
  async redact<T extends Pick<Message, 'body' | 'via_agent_id'> & { agent_summary_body?: string | null }>(
    tx: DbTransaction, session: DbSession, messages: T[],
  ) {
    const refs = agentRefs(messages.flatMap((message) => [message.body, message.agent_summary_body ?? '']));
    for (const message of messages) if (message.via_agent_id) refs.ids.add(message.via_agent_id);
    const names = await this.visibleNames(tx, session, [...refs.ids]);
    const visible = new Set(names.keys());
    const hidden = await this.hiddenNames(tx, session, refs, visible);
    return messages.map(({ agent_summary_body: detail, ...message }) => {
      const agentId = message.via_agent_id && visible.has(message.via_agent_id) ? message.via_agent_id : null;
      const body = agentId && detail && !saysTakenOver(message.body) ? detail : message.body;
      return { ...message, body: redactAgents(currentAgentNames(body, names), visible, hidden), via_agent_id: agentId };
    });
  }

  async redactThread<T extends Pick<Message, 'body' | 'via_agent_id'>>(
    tx: DbTransaction, session: DbSession, messages: T[], answeringId: string,
  ) {
    const refs = agentRefs(messages.map((message) => message.body));
    const kept = new Set([answeringId]);
    const hidden = await this.hiddenNames(tx, session, refs, kept);
    return messages.map((message) => ({ ...message, body: redactAgents(message.body, kept, hidden) }));
  }

  async redactThreadText(tx: DbTransaction, session: DbSession, text: string, answeringId: string) {
    return (await this.redactThread(tx, session, [{ body: text, via_agent_id: null }], answeringId))[0].body;
  }

  private localLevel(row: AgentRow, session: DbSession, tier: Tier): UseLevel | null {
    // 幕僚 and personal agents serve their owner only; RLS already hides other people's.
    if (row.kind === 'team' || row.owner_id !== session.userId) return null;
    return tier === 'core' || tier === 'inner' ? 'approve' : 'assign';
  }
}

export function readFallbackModels(value: unknown, agentId: string) {
  const items = Array.isArray(value) ? value : [];
  const good = items.flatMap((item) => {
    const parsed = fallbackModel.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  }).slice(0, 2);
  if (good.length !== items.length || !Array.isArray(value)) console.warn('[agents] ' + agentId + ': skipped unreadable fallback models');
  return good;
}

export function readAvatar(value: string | null | undefined, agentId: string): AgentAvatar | null {
  if (value === null || value === undefined) return null;
  const parsed = agentAvatar.safeParse(value);
  if (!parsed.success) console.warn('[agents] ' + agentId + ': unknown avatar, using the default');
  return parsed.success ? parsed.data : null;
}

async function unusedAvatar(tx: DbTransaction, session: DbSession, agentId: string, templateId: string | undefined): Promise<AgentAvatar> {
  const own = (await sql<Pick<AgentRow, 'id' | 'avatar' | 'template_id'>>`select id, avatar, template_id from agents
    where tenant_id = ${session.tenantId} and owner_id = ${session.userId} and kind = 'personal'`.execute(tx)).rows;
  const shown = own.map((row) => readAvatar(row.avatar, row.id) ?? defaultAvatarFor(row.id, 'personal', row.template_id));
  const uses = (code: AgentAvatar) => shown.filter((other) => other === code).length;
  const first = defaultAvatarFor(agentId, 'personal', templateId);
  if (uses(first) === 0) return first;
  return agentAvatars.filter((code) => code !== 'av01').reduce<AgentAvatar>((best, code) => uses(code) < uses(best) ? code : best, 'av02');
}

function toAgent(row: AgentRow, level: UseLevel): Agent {
  return agentRecord.parse({
    id: row.id, tenant_id: row.tenant_id, kind: row.kind, name: row.name, avatar: readAvatar(row.avatar, row.id),
    title: row.title,
    owner_id: row.owner_id,
    runtime: row.runtime, model: row.model, scope: row.scope, capability: row.capability,
    reasoning_effort: row.reasoning_effort, fallback_models: readFallbackModels(row.fallback_models, row.id),
    home_channel_id: row.home_channel_id, status: row.status, template_id: row.template_id,
    created_at: iso(row.created_at), updated_at: iso(row.updated_at), my_use: level,
    ...(row.kind === 'team' ? { position: row.position_tier, channel_scope_id: row.channel_scope_id } : {}),
  });
}

// ---- Use lists -------------------------------------------------------------------

const toTuple = (grant: UseGrant): GrantTuple => {
  switch (grant.subject) {
    case 'channel': return { subject: 'channel', subject_id: grant.channel_id, level: grant.level };
    case 'group': return { subject: 'group', subject_id: grant.group_id, level: grant.level };
    case 'role': return { subject: 'role', subject_id: grant.role, level: grant.level };
    case 'user': return { subject: 'user', subject_id: grant.user_id, level: grant.level };
  }
};
const fromTuple = (tuple: GrantTuple): UseGrant => {
  switch (tuple.subject) {
    case 'channel': return { subject: 'channel', channel_id: tuple.subject_id, level: tuple.level };
    case 'group': return { subject: 'group', group_id: tuple.subject_id, level: tuple.level };
    case 'role': return { subject: 'role', role: tuple.subject_id as 'owner' | 'admin' | 'member', level: tuple.level };
    case 'user': return { subject: 'user', user_id: tuple.subject_id, level: tuple.level };
  }
};

function refuseLegacyClose(row: Pick<AgentRow, 'position_tier' | 'open_to_outer'>, openToOuter: boolean | undefined) {
  if (openToOuter === false && row.position_tier === null && row.open_to_outer) {
    throw new ApiError('BAD_REQUEST', grantRefusalMessages.open_to_outer);
  }
}

function refuseLegacyGrants(grants: readonly GrantTuple[], openToOuter: boolean | undefined) {
  if (openToOuter === true) throw new ApiError('BAD_REQUEST', grantRefusalMessages.open_to_outer);
  for (const grant of grants) {
    if (grant.subject === 'channel') throw new ApiError('BAD_REQUEST', grantRefusalMessages.channel);
    if (grant.subject === 'role') throw new ApiError('BAD_REQUEST', grantRefusalMessages.role);
    if (grant.level === 'approve') throw new ApiError('BAD_REQUEST', grantRefusalMessages.approve);
  }
}

export const sameFallbackMessage = '備用模型不能跟主模型相同。';
function refuseSameFallback(main: { engine: string; model: string }, fallbacks: readonly FallbackModel[]) {
  if (fallbacks.some((item) => item.engine === main.engine && item.model === main.model)) {
    throw new ApiError('BAD_REQUEST', sameFallbackMessage);
  }
}

// N-1: a channel scope must be a channel of the same tenant.
async function requireChannel(tx: DbTransaction, session: DbSession, channelId: string) {
  const found = (await sql`select 1 from channels where tenant_id = ${session.tenantId} and id = ${channelId}`.execute(tx)).rows;
  if (found.length === 0) throw new ApiError('NOT_FOUND');
}

// Every subject must exist and be visible to the person writing the list; one entry per subject.
async function validateGrants(tx: DbTransaction, session: DbSession, grants: readonly GrantTuple[]) {
  const keys = new Set(grants.map((grant) => grant.subject + ':' + grant.subject_id));
  if (keys.size !== grants.length) throw new ApiError('BAD_REQUEST');
  for (const grant of grants) {
    const exists = grant.subject === 'role' ? true
      : grant.subject === 'channel'
        ? (await sql`select 1 from channels where tenant_id = ${session.tenantId} and id = ${grant.subject_id}`.execute(tx)).rows.length > 0
        : grant.subject === 'group'
          ? (await sql`select 1 from groups where tenant_id = ${session.tenantId} and id = ${grant.subject_id}`.execute(tx)).rows.length > 0
          : Boolean(await tx.selectFrom('member').select('id').where('organizationId', '=', session.tenantId)
            .where('userId', '=', grant.subject_id).executeTakeFirst());
    if (!exists) throw new ApiError('BAD_REQUEST');
  }
}

async function replaceGrants(tx: DbTransaction, session: DbSession, agentId: string, grants: readonly GrantTuple[]) {
  await sql`delete from agent_grants where tenant_id = ${session.tenantId} and agent_id = ${agentId}`.execute(tx);
  for (const grant of grants) {
    await sql`insert into agent_grants (tenant_id, agent_id, subject, subject_id, level)
      values (${session.tenantId}, ${agentId}, ${grant.subject}, ${grant.subject_id}, ${grant.level})`.execute(tx);
  }
}

async function replaceExclusions(tx: DbTransaction, session: DbSession, agentId: string, entries: readonly UseExclusion[]) {
  const tuples = entries.map((entry) => ({
    subject: entry.subject, subject_id: entry.subject === 'user' ? entry.user_id : entry.group_id, level: 'ask' as const,
  }));
  await validateGrants(tx, session, tuples);
  await sql`delete from agent_exclusions where tenant_id = ${session.tenantId} and agent_id = ${agentId}`.execute(tx);
  for (const entry of tuples) {
    await sql`insert into agent_exclusions (tenant_id, agent_id, subject, subject_id)
      values (${session.tenantId}, ${agentId}, ${entry.subject}, ${entry.subject_id})`.execute(tx);
  }
}

async function groupIsExcluded(tx: DbTransaction, session: DbSession, groupId: string) {
  return (await sql<{ found: boolean }>`select exists (select from agent_exclusions where tenant_id = ${session.tenantId}
    and subject = 'group' and subject_id = ${groupId}) as found`.execute(tx)).rows[0].found;
}

async function accessLists(tx: DbTransaction, session: DbSession, agentId: string) {
  const grants = await readGrants(tx, session, agentId);
  const excluded = (await sql<{ subject: string; subject_id: string }>`select subject, subject_id from agent_exclusions
    where tenant_id = ${session.tenantId} and agent_id = ${agentId} order by subject, subject_id`.execute(tx)).rows;
  const agent = (await sql<{ guest_ask: boolean; name: string }>`select guest_ask, name from agents
    where tenant_id = ${session.tenantId} and id = ${agentId}`.execute(tx)).rows.at(0);
  return {
    grants: JSON.stringify(grants.map((row) => [row.subject, row.subject_id, row.level])),
    excluded: JSON.stringify(excluded.map((row) => [row.subject, row.subject_id])),
    guestAsk: agent?.guest_ask ?? false, name: agent?.name ?? '',
  };
}

type AccessLists = Awaited<ReturnType<typeof accessLists>>;
export function opensAccess(before: AccessLists, after: AccessLists) {
  const held = new Map((JSON.parse(before.grants) as [string, string, UseLevel][])
    .map(([subject, id, level]) => [JSON.stringify([subject, id]), useLevels.indexOf(level)]));
  const kept = new Set((JSON.parse(after.excluded) as [string, string][]).map((entry) => JSON.stringify(entry)));
  return (!before.guestAsk && after.guestAsk)
    || (JSON.parse(after.grants) as [string, string, UseLevel][])
      .some(([subject, id, level]) => useLevels.indexOf(level) > (held.get(JSON.stringify([subject, id])) ?? -1))
    || (JSON.parse(before.excluded) as [string, string][]).some((entry) => !kept.has(JSON.stringify(entry)));
}

/** The notice to the other core members: which lists changed, never who is on them. */
function accessListNotice(actor: string, guest: string, before: AccessLists | null, after: AccessLists) {
  const parts: string[] = [];
  if ((before?.grants ?? '[]') !== after.grants) parts.push('例外名單（可交辦／可提問）');
  if ((before?.excluded ?? '[]') !== after.excluded) parts.push('排除名單');
  if ((before?.guestAsk ?? false) !== after.guestAsk) parts.push(`「${guest}可提問」` + (after.guestAsk ? '（已開啟）' : '（已關閉）'));
  if (parts.length === 0) return null;
  return `${actor} ${before ? '修改了' : '建立'}公司 Agent「${after.name}」${before ? '的' : '時設定了'}${parts.join('、')}，`
    + '已立即生效。請到 Agent 設定頁查看。';
}

async function actorName(tx: DbTransaction, session: DbSession) {
  return (await sql<{ name: string }>`select name from "user" where id = ${session.userId}`.execute(tx)).rows.at(0)?.name ?? '';
}

async function readGrants(tx: DbTransaction, session: DbSession, agentId: string) {
  return (await sql<GrantTuple>`select subject, subject_id, level from agent_grants
    where tenant_id = ${session.tenantId} and agent_id = ${agentId} order by subject, subject_id`.execute(tx)).rows;
}

// ---- Groups ----------------------------------------------------------------------

async function readGroups(tx: DbTransaction, session: DbSession, groupId?: string) {
  const rows = (await sql<{ id: string; tenant_id: string; name: string; created_at: Date; member_ids: string[] }>`select
      g.id, g.tenant_id, g.name, g.created_at,
      coalesce((select array_agg(m.user_id order by m.user_id) from group_members m
        where m.tenant_id = g.tenant_id and m.group_id = g.id), '{}') as member_ids
    from groups g where g.tenant_id = ${session.tenantId} ${groupId ? sql`and g.id = ${groupId}` : sql``}
    order by lower(g.name), g.id`.execute(tx)).rows;
  return rows.map((row) => groupRecord.parse({ ...row, created_at: iso(row.created_at) }));
}

// ---- Routes ----------------------------------------------------------------------

export interface AgentRouteOptions {
  access: AgentAccess;
  limiter: RateLimiter;
  changes: TierChanges;
}

const listQuery = z.strictObject({ kind: agentKind.optional() });
const groupMemberAdd = z.strictObject({ user_id: UserId });

export function agentRoutes(db: Db, audit: Audit, { access, limiter, changes }: AgentRouteOptions) {
  const tierChanges = changes; // PATCH /agents/:id has a local `changes` (the edited columns)
  const routes = new Hono<{ Variables: { session: DbSession } }>();
  const run = <T>(session: DbSession, operation: (tx: DbTransaction) => Promise<T>) => withSession(db, session, operation);
  const sync = access.sync;
  const param = (value: string | undefined) => {
    if (!value) throw new ApiError('NOT_FOUND');
    return value;
  };
  const takeSlot = (session: DbSession) => {
    if (!limiter.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
  };
  const parse = async <T>(request: Request, schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }) => {
    const result = schema.safeParse(await readBody(request));
    if (!result.success) throw new ApiError('BAD_REQUEST');
    return result.data;
  };
  // A use-list write that OpenFGA cannot confirm must not succeed quietly: 503 UNAVAILABLE (retryable).
  const pushOrUnavailable = async (tx: DbTransaction, tenantId: string, object: { type: 'agent'; id: string }) => {
    try {
      await sync.pushInTransaction(tx, tenantId, object);
    } catch (error) {
      if (error instanceof AuthzUnavailable && !(error instanceof AgentMarkCleared)) {
        throw Object.assign(new ApiError('UNAVAILABLE'), { cause: error });
      }
      throw error;
    }
  };
  const settled = async <T>(tenantId: string, agentId: string, change: () => Promise<T>): Promise<T> => {
    try {
      return await change();
    } catch (error) {
      if (error instanceof AuthzUnavailable) throw error;
      await sync.flush(tenantId, [{ type: 'agent', id: agentId }]);
      throw error;
    }
  };
  /**
   * A change that pushes the agent from its own transaction: the mark is committed first, so a push that lands before
   * a failed commit stays visible as pending, and the transaction checks it is still there when it first marks or pushes
   * the agent (expectAgentMark). A retry that confirmed it in between: marked again and run once more, then 503.
   */
  const marked = async <T>(tenantId: string, agentId: string, change: () => Promise<T>): Promise<T> => {
    for (let left = 2; ; left -= 1) {
      await sync.markPendingCommitted(tenantId, { type: 'agent', id: agentId });
      try {
        return await settled(tenantId, agentId, change);
      } catch (error) {
        if (!(error instanceof AgentMarkCleared) || left <= 1) throw error;
      }
    }
  };
  /** marked, with the agent held from before its mark until the change has ended: reconcile of this AuthzSync passes
   *  it over meanwhile (withAgentHeld). */
  const markedAndHeld = <T>(tenantId: string, agentId: string, change: () => Promise<T>) =>
    sync.withAgentHeld(tenantId, agentId, () => marked(tenantId, agentId, change));
  const requireAdmin = async (tx: DbTransaction, session: DbSession) => {
    await sync.require(tx, session, 'manage_tiers');
  };
  const managedAgent = async (tx: DbTransaction, session: DbSession, agentId: string, lock = false) => {
    await requireAdmin(tx, session);
    await sync.require(tx, session, 'manage_team_agents');
    const row = (await sql<AgentRow>`select * from agents where tenant_id = ${session.tenantId} and id = ${agentId}
      ${lock ? sql`for update` : sql``}`.execute(tx)).rows.at(0);
    if (!row) throw new ApiError('NOT_FOUND');
    if (row.kind !== 'team') throw new ApiError('BAD_REQUEST');
    return row;
  };
  // The manager's view: a core member may manage a channel-only agent they cannot use (my_use = ask for display).
  const managedView = async (tx: DbTransaction, session: DbSession, agentId: string) => {
    const found = await access.levelOf(tx, session, agentId);
    if (found) return toAgent(found.row, found.level);
    const row = (await sql<AgentRow>`select * from agents where tenant_id = ${session.tenantId} and id = ${agentId}`
      .execute(tx)).rows.at(0);
    if (!row) throw new ApiError('NOT_FOUND');
    return toAgent(row, 'ask');
  };
  const notifyAgentCore = async (tx: DbTransaction, session: DbSession, agentName: string, before: Tier | null) => {
    const { core } = await tierNames(tx, session.tenantId);
    await changes.notifyCoreChange(tx, session, [], `主要管理員 ${await actorName(tx, session)} 已把公司 Agent「${agentName}」`
      + (before ? '的職位升到' : '的職位設為') + core + '，立即生效。');
  };
  // One open position or scope change per agent (core_tier_changes, subject 'agent').
  const refuseOpenChange = async (tx: DbTransaction, session: DbSession, agentId: string) => {
    const open = (await sql`select 1 from core_tier_changes where tenant_id = ${session.tenantId} and subject = 'agent'
      and target_id = ${agentId} and status = 'pending_confirmation'`.execute(tx)).rows.length > 0;
    if (open) throw new ApiError('CONFLICT');
  };

  routes.get('/me', async (c) => {
    const session = c.get('session');
    return c.json(await run(session, async (tx) => {
      const role = await tenantRole(tx, session);
      if (!role) throw new ApiError('UNAUTHORIZED');
      const tier = await access.currentTier(tx);
      if (!tier) throw new ApiError('UNAUTHORIZED');
      const company = (await sql<{ name: string }>`select name from tenants where id = ${session.tenantId}`.execute(tx)).rows.at(0);
      const [create_channel, manage_team_agents, manage_tiers, approve_high_risk, ...invites] = await Promise.all([
        sync.check(tx, session, 'create_channel'), sync.check(tx, session, 'manage_team_agents'),
        sync.check(tx, session, 'manage_tiers'), sync.check(tx, session, 'approve_high_risk'),
        ...tiers.map((tier) => sync.check(tx, session, `invite_${tier}`)),
      ]);
      const workspace_admin = await isWorkspaceAdmin(tx);
      // The same answer the claim list, claim and release give (work-claims.ts).
      const claim_work = await changesWork(tx);
      return meView.parse({ user_id: session.userId, tenant_id: session.tenantId, tenant_role: role, tier,
        permissions: { create_channel, manage_team_agents, manage_tiers, approve_high_risk, workspace_admin, claim_work,
          invite: tiers.filter((tier, index) => invites[index] && (tier !== 'core' || workspace_admin)) }, tenant_name: company?.name });
    }));
  });

  routes.get('/agent-templates', (c) => c.json(agentTemplateList.parse({ items: templates })));

  routes.get('/agents', async (c) => {
    const query = listQuery.safeParse(c.req.query());
    if (!query.success) throw new ApiError('BAD_REQUEST');
    const session = c.get('session');
    return c.json(agentList.parse({ items: await run(session, (tx) => access.usable(tx, session, query.data.kind)) }));
  });

  const detail = async (tx: DbTransaction, session: DbSession, agentId: string) => {
    const found = await access.levelOf(tx, session, agentId);
    if (!found) throw new ApiError('NOT_FOUND');
    const team = found.row.kind === 'team';
    const manager = team ? await sync.check(tx, session, 'manage_team_agents') : found.row.owner_id === session.userId;
    const excluded = manager && team ? (await sql<{ subject: 'group' | 'user'; subject_id: string }>`
      select subject, subject_id from agent_exclusions where tenant_id = ${session.tenantId} and agent_id = ${agentId}
      order by subject, subject_id`.execute(tx)).rows.map((entry) => entry.subject === 'user'
        ? { subject: 'user', user_id: entry.subject_id } : { subject: 'group', group_id: entry.subject_id }) : null;
    return agentDetail.parse({
      ...toAgent(found.row, found.level),
      system_prompt: manager ? found.row.system_prompt : null,
      grants: manager && team ? (await readGrants(tx, session, agentId)).map(fromTuple) : null,
      open_to_outer: manager && team ? found.row.open_to_outer : null,
      guest_ask: manager && team ? found.row.guest_ask : null,
      excluded,
      accept_agent_questions: manager && found.row.kind === 'personal' ? found.row.accept_agent_questions : null,
    });
  };

  routes.get('/agents/:id', async (c) => {
    const session = c.get('session');
    return c.json(await run(session, (tx) => detail(tx, session, param(c.req.param('id')))));
  });

  routes.post('/agents', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const input = await parse(c.req.raw, agentCreate);
    const template = templates.find((item) => item.id === input.template_id);
    if (input.template_id && !template) throw new ApiError('BAD_REQUEST');
    const title = input.title === undefined ? template?.name ?? null : input.title;
    refuseSameFallback(input.model, input.fallback_models ?? []);
    const id = 'agt_' + randomUUID();
    const team = input.kind === 'team';
    const position = team ? input.position ?? null : null;
    if (team && position === null) throw new ApiError('BAD_REQUEST');
    const toCore = position === 'core';
    const promotion = position !== null && tierAtLeast(position, 'inner') && !toCore;
    if (team) await run(session, (tx) => sync.require(tx, session, 'manage_team_agents'));
    const create = () => run(session, async (tx) => {
      let sole = false;
      if (toCore) {
        await lockMembership(tx, session.tenantId);
        await requireAdmin(tx, session);
        await requireWorkspaceAdmin(tx);
      }
      if (promotion) {
        await requireAdmin(tx, session);
        sole = await changes.soleCore(tx, session);
      }
      const start = promotion && !sole ? 'outer' : position;
      let grants: GrantTuple[] = [];
      if (team) {
        await sync.require(tx, session, 'manage_team_agents');
        sync.expectAgentMark(tx, session.tenantId, id);
        const homeId = input.home_channel_id ?? '';
        const home = (await sql<{ role: string | null }>`select br_channel_role(tenant_id, id) as role from channels
          where tenant_id = ${session.tenantId} and id = ${homeId}`.execute(tx)).rows.at(0);
        if (!home) throw new ApiError('NOT_FOUND');
        grants = (input.grants ?? []).map(toTuple);
        refuseLegacyGrants(grants, input.open_to_outer);
        await validateGrants(tx, session, grants);
        if (input.channel_scope_id) await requireChannel(tx, session, input.channel_scope_id);
      }
      if (toCore || (promotion && sole)) await refuseWhileComputerUse(tx, session);
      const avatar = input.avatar === undefined && !team ? await unusedAvatar(tx, session, id, input.template_id) : input.avatar ?? null;
      await sql`insert into agents (id, tenant_id, kind, name, owner_id, system_prompt, runtime, model, scope, capability,
          home_channel_id, template_id, open_to_outer, guest_ask, position_tier, channel_scope_id, reasoning_effort, fallback_models, avatar,
          title)
        values (${id}, ${session.tenantId}, ${input.kind}, ${input.name}, ${session.userId}, ${input.system_prompt},
          ${input.runtime}, ${JSON.stringify(input.model)}, ${JSON.stringify(input.scope)}, ${JSON.stringify(input.capability)},
          ${input.home_channel_id ?? null}, ${input.template_id ?? null}, false, ${input.guest_ask ?? false},
          ${start}, ${team ? input.channel_scope_id ?? null : null}, ${input.reasoning_effort ?? null},
          ${JSON.stringify(input.fallback_models ?? [])}, ${avatar}, ${title})`.execute(tx);
      if (team) {
        await replaceGrants(tx, session, id, grants);
        if (input.excluded) await replaceExclusions(tx, session, id, input.excluded);
      }
      if (position && start && position !== start) await changes.requestAgentPromotion(tx, session, id, start, position);
      await audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'agent.created', objectId: id,
        metadata: {
          kind: input.kind, runtime: input.runtime, prompt_length: input.system_prompt.length,
          prompt_sha256: sha256(input.system_prompt), grant_count: grants.length, template_id: input.template_id ?? null,
        },
      });
      if (sole && position) {
        await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'agent.position_changed',
          objectId: id, metadata: { position_before: null, position_after: position, sole_core: true } });
      }
      if (toCore) {
        await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'agent.position_changed',
          objectId: id, metadata: { position_before: null, position_after: 'core' } });
        await notifyAgentCore(tx, session, input.name, null);
      }
      if (team) {
        const notice = accessListNotice(await actorName(tx, session), (await tierNames(tx, session.tenantId)).guest, null,
          await accessLists(tx, session, id));
        if (notice) await changes.notifyOtherCores(tx, session, notice);
      }
      // OpenFGA write inside the transaction: if it fails, nothing is created (fail closed).
      if (team) await pushOrUnavailable(tx, session.tenantId, { type: 'agent', id });
      return detail(tx, session, id);
    });
    const created = team ? await markedAndHeld(session.tenantId, id, create) : await create();
    return c.json(created, 201);
  });

  routes.patch('/agents/:id', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const agentId = param(c.req.param('id'));
    const input = await parse(c.req.raw, agentUpdate);
    if (Object.keys(input).length === 0) throw new ApiError('BAD_REQUEST');
    const sharing = input.grants !== undefined || input.excluded !== undefined ||
      input.open_to_outer !== undefined || input.guest_ask !== undefined || input.channel_scope_id !== undefined;
    refuseLegacyGrants((input.grants ?? []).map(toTuple), input.open_to_outer);
    const scopeTo = input.channel_scope_id;
    if (scopeTo !== undefined) {
      const widening = await run(session, async (tx) => {
        await sync.require(tx, session, 'manage_team_agents');
        const row = (await sql<{ kind: string; channel_scope_id: string | null }>`select kind, channel_scope_id from agents
          where tenant_id = ${session.tenantId} and id = ${agentId}`.execute(tx)).rows.at(0);
        return row?.kind === 'team' && row.channel_scope_id !== null && row.channel_scope_id !== scopeTo;
      });
      if (widening) {
        if (Object.keys(input).length !== 1) throw new ApiError('BAD_REQUEST');
        const result = await markedAndHeld(session.tenantId, agentId, () => run(session, async (tx) => {
          const row = await managedAgent(tx, session, agentId, true);
          if (row.channel_scope_id === null || row.channel_scope_id === scopeTo) throw new ApiError('CONFLICT');
          await refuseOpenChange(tx, session, agentId);
          if (scopeTo) await requireChannel(tx, session, scopeTo);
          if (await changes.soleCore(tx, session)) {
            await refuseWhileComputerUse(tx, session);
            // After soleCore: the membership lock before the sync row, as a member change takes them.
            sync.expectAgentMark(tx, session.tenantId, agentId);
            await changes.applyAgentScope(tx, session, agentId, scopeTo, true);
            await pushOrUnavailable(tx, session.tenantId, { type: 'agent', id: agentId });
            return { agent: await detail(tx, session, agentId) };
          }
          return { change: await changes.requestAgentScope(tx, session, agentId, row.channel_scope_id, scopeTo) };
        }));
        await sync.flush(session.tenantId, [{ type: 'agent', id: agentId }]);
        return result.change ? c.json(result.change, 202) : c.json(result.agent);
      }
    }
    const precheck = await run(session, async (tx) => {
      const found = await access.confirmedLevelOf(tx, session, agentId);
      if (!found) throw new ApiError('NOT_FOUND');
      if (found.row.kind === 'team') await sync.require(tx, session, 'manage_team_agents');
      else if (found.row.owner_id !== session.userId) throw new ApiError('FORBIDDEN');
      if (sharing && found.row.kind !== 'team') throw new ApiError('BAD_REQUEST');
      // only a personal Agent has the switch; its owner is the only one who reaches this line for one.
      if (input.accept_agent_questions !== undefined && found.row.kind !== 'personal') throw new ApiError('BAD_REQUEST');
      refuseLegacyClose(found.row, input.open_to_outer);
      return found.row.kind;
    });
    const regrant = sharing && precheck === 'team';
    // The 幕僚 itself may be called so; the kind of an Agent never changes.
    if (input.name !== undefined && precheck !== 'staff' && agentNameReserved(input.name)) {
      throw new ApiError('BAD_REQUEST', agentNameReservedMessage);
    }
    const update = () => run(session, async (tx) => {
      const before = (await sql<AgentRow>`select * from agents where tenant_id = ${session.tenantId} and id = ${agentId}
        for update`.execute(tx)).rows.at(0);
      if (!before) throw new ApiError('NOT_FOUND');
      if (before.kind === 'team') await sync.require(tx, session, 'manage_team_agents');
      if (regrant) sync.expectAgentMark(tx, session.tenantId, agentId);
      // A scope set meanwhile: changing it now would widen without the second core member.
      if (scopeTo !== undefined && before.channel_scope_id !== null && before.channel_scope_id !== scopeTo) {
        throw new ApiError('CONFLICT');
      }
      refuseLegacyClose(before, input.open_to_outer);
      if (input.system_prompt !== undefined && before.kind !== 'team') {
        await assertInstructionsFit(tx, session, before, { systemPrompt: input.system_prompt });
      }
      if (input.system_prompt !== undefined) await refusePromptWhileComputerUse(tx, session, [agentId]);
      // Turning it on lets other people's Agents ask this one: that opens access, so it waits. Turning it off does not.
      if (input.accept_agent_questions === true && !before.accept_agent_questions) await refuseWhileComputerUse(tx, session);
      const grants = input.grants?.map(toTuple);
      if (input.model || input.fallback_models) {
        refuseSameFallback(input.model ?? modelPreference.parse(before.model),
          input.fallback_models ?? readFallbackModels(before.fallback_models, agentId));
      }
      const listsBefore = regrant ? await accessLists(tx, session, agentId) : null;
      const changes = Object.entries({
        name: input.name, avatar: input.avatar, title: input.title, system_prompt: input.system_prompt,
        model: input.model && JSON.stringify(input.model), scope: input.scope && JSON.stringify(input.scope),
        reasoning_effort: input.reasoning_effort,
        fallback_models: input.fallback_models && JSON.stringify(input.fallback_models),
        capability: input.capability && JSON.stringify(input.capability),
        open_to_outer: input.open_to_outer,
        guest_ask: input.guest_ask,
        channel_scope_id: input.channel_scope_id,
        accept_agent_questions: input.accept_agent_questions,
      }).filter(([, value]) => value !== undefined);
      if (input.channel_scope_id) await requireChannel(tx, session, input.channel_scope_id);
      if (changes.length > 0) {
        await sql`update agents set ${sql.join(changes.map(([column, value]) => sql`${sql.ref(column)} = ${value}`))},
          updated_at = now() where tenant_id = ${session.tenantId} and id = ${agentId}`.execute(tx);
        await audit.record(tx, {
          tenantId: session.tenantId, actorId: session.userId, action: 'agent.updated', objectId: agentId,
          metadata: {
            fields: changes.map(([column]) => column),
            ...(input.system_prompt ? { prompt_length: input.system_prompt.length, prompt_sha256: sha256(input.system_prompt) } : {}),
            ...(input.accept_agent_questions !== undefined ? { accept_agent_questions: input.accept_agent_questions } : {}),
          },
        });
      }
      if (regrant) {
        if (grants) {
          await validateGrants(tx, session, grants);
          await replaceGrants(tx, session, agentId, grants);
        }
        if (input.excluded) await replaceExclusions(tx, session, agentId, input.excluded);
        const listsAfter = await accessLists(tx, session, agentId);
        // Thrown here, the whole change rolls back, whatever else it held.
        if (listsBefore && opensAccess(listsBefore, listsAfter)) await refuseWhileComputerUse(tx, session);
        const guestAskChanged = listsBefore !== null && listsBefore.guestAsk !== listsAfter.guestAsk;
        await audit.record(tx, {
          tenantId: session.tenantId, actorId: session.userId, action: 'agent.grants_changed', objectId: agentId,
          metadata: { grant_count: grants?.length ?? null, excluded_count: input.excluded?.length ?? null,
            ...(guestAskChanged ? { guest_ask_before: listsBefore.guestAsk, guest_ask_after: listsAfter.guestAsk } : {}) },
        });
        const notice = accessListNotice(await actorName(tx, session), (await tierNames(tx, session.tenantId)).guest,
          listsBefore, listsAfter);
        if (notice) await tierChanges.notifyOtherCores(tx, session, notice);
        await pushOrUnavailable(tx, session.tenantId, { type: 'agent', id: agentId });
      }
      return detail(tx, session, agentId);
    });
    const updated = regrant ? await markedAndHeld(session.tenantId, agentId, update) : await update();
    return c.json(updated);
  });

  routes.put('/agents/:id/position', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const agentId = param(c.req.param('id'));
    const { position } = await parse(c.req.raw, agentPositionUpdate);
    // Pending first (committed), so a push that lands before a failed commit stays visible as pending.
    await run(session, (tx) => managedAgent(tx, session, agentId));
    const result = await markedAndHeld(session.tenantId, agentId, () => run(session, async (tx) => {
      if (position === 'core') await lockMembership(tx, session.tenantId);
      const row = await managedAgent(tx, session, agentId, true);
      const before = row.position_tier;
      if (before === position) return { agent: await managedView(tx, session, agentId) };
      if (before !== null && !tierAtLeast(position, before)) {
        sync.expectAgentMark(tx, session.tenantId, agentId);
        await changes.applyAgentPosition(tx, session, agentId, before, position);
        await pushOrUnavailable(tx, session.tenantId, { type: 'agent', id: agentId });
        return { agent: await managedView(tx, session, agentId) };
      }
      await refuseOpenChange(tx, session, agentId);
      if (position === 'core') {
        await requireWorkspaceAdmin(tx);
        await refuseWhileComputerUse(tx, session);
        sync.expectAgentMark(tx, session.tenantId, agentId);
        await changes.applyAgentPosition(tx, session, agentId, before, position);
        await notifyAgentCore(tx, session, row.name, before);
        await pushOrUnavailable(tx, session.tenantId, { type: 'agent', id: agentId });
        return { agent: await managedView(tx, session, agentId) };
      }
      if (await changes.soleCore(tx, session)) {
        await refuseWhileComputerUse(tx, session);
        sync.expectAgentMark(tx, session.tenantId, agentId);
        await changes.applyAgentPosition(tx, session, agentId, before, position, session.userId, true);
        await pushOrUnavailable(tx, session.tenantId, { type: 'agent', id: agentId });
        return { agent: await managedView(tx, session, agentId) };
      }
      // before null = a first position: the request keeps null, so confirming it still matches (must-fix 3).
      return { change: await changes.requestAgentPromotion(tx, session, agentId, before, position) };
    }));
    await sync.flush(session.tenantId, [{ type: 'agent', id: agentId }]);
    return result.change ? c.json(result.change, 202) : c.json(result.agent);
  });

  interface ReviewRow {
    id: string; agent_id: string; agent_name: string; kind: D1Review['kind']; subject: D1Review['subject'];
    subject_id: string; level: UseLevel; old_level: UseLevel | null; status: D1Review['status'];
    created_at: Date; decided_at: Date | null; decided_by: string | null;
    rule: D1Review['rule']; tier: Tier | null; group_key: string | null; remedy: D1ReviewRemedy | null; batch_id: string | null;
  }
  const toReview = (row: ReviewRow) => d1ReviewRecord.parse({
    ...row, created_at: iso(row.created_at), decided_at: row.decided_at ? iso(row.decided_at) : null,
  });
  const readReviews = async (tx: DbTransaction, session: DbSession, ids?: readonly string[]) =>
    (await sql<ReviewRow>`select r.id, r.agent_id, a.name as agent_name, r.kind, r.subject, r.subject_id, r.level,
        r.old_level, r.status, r.created_at, r.decided_at, r.decided_by, r.rule, r.tier, r.group_key, r.remedy, r.batch_id
      from d1_review r join agents a on a.tenant_id = r.tenant_id and a.id = r.agent_id
      where r.tenant_id = ${session.tenantId} ${ids ? sql`and r.id = any(${[...ids]}::text[])` : sql``}
      order by (r.status = 'pending') desc, r.created_at, r.id`.execute(tx)).rows;
  /** Plans the agents with the dropped rows in place: every remedy must take its widening away (else 400). */
  const checkRemedies = async (tx: DbTransaction, session: DbSession, rows: readonly D1Decided[]) => {
    for (const row of rows) if (row.remedy?.kind === 'channel_scope') await requireChannel(tx, session, row.remedy.channel_id);
    const planned = await planD1(tx, session, [...new Set(rows.map((row) => row.agent_id))], rows);
    const failed = planned.unsigned.some((entry) => (entry.reason === 'remedy_ineffective' || entry.reason === 'remedy_conflict')
      && rows.some((row) => row.agent_id === entry.agent_id && row.subject_id === entry.subject_id));
    if (failed) throw new ApiError('BAD_REQUEST');
  };
  const decide = async (tx: DbTransaction, session: DbSession, row: ReviewRow, decision: 'confirm' | 'drop',
    remedy: D1ReviewRemedy | null, batchId: string | null) => {
    await sql`update d1_review set status = ${decision === 'confirm' ? 'confirmed' : 'dropped'},
        decided_at = clock_timestamp(), decided_by = ${session.userId},
        remedy = ${remedy ? JSON.stringify(remedy) : null}::jsonb, batch_id = ${batchId}
      where tenant_id = ${session.tenantId} and id = ${row.id}`.execute(tx);
    await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId,
      action: decision === 'confirm' ? 'authz.d1_review_confirmed' : 'authz.d1_review_dropped', objectId: row.id,
      metadata: { agent_id: row.agent_id, review_kind: row.kind, ...(batchId ? { batch_id: batchId } : {}),
        ...(remedy ? { remedy: remedy.kind } : {}) } });
  };
  const lockedRows = async (tx: DbTransaction, session: DbSession, where: ReturnType<typeof sql>) =>
    (await sql<ReviewRow>`select r.*, '' as agent_name from d1_review r
      where r.tenant_id = ${session.tenantId} and ${where} order by r.id for update`.execute(tx)).rows;

  // Mounted under /api (app.ts graph router).
  routes.get(d1ReviewPaths.list.replace(/^\/api/, ''), async (c) => {
    const session = c.get('session');
    const items = await run(session, async (tx) => {
      await requireAdmin(tx, session);
      return (await readReviews(tx, session)).map(toReview);
    });
    return c.json(d1ReviewList.parse({ items }));
  });

  routes.post(d1ReviewPaths.decide(':id').replace(/^\/api/, ''), async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const reviewId = param(c.req.param('id'));
    const { decision, remedy } = await parse(c.req.raw, d1ReviewDecision);
    if (remedy && decision !== 'drop') throw new ApiError('BAD_REQUEST');
    const target = await run(session, async (tx) => {
      await requireAdmin(tx, session);
      const found = (await readReviews(tx, session, [reviewId])).at(0);
      if (!found) throw new ApiError('NOT_FOUND');
      return found.agent_id;
    });
    const review = await markedAndHeld(session.tenantId, target, () => run(session, async (tx) => {
      const agent = await managedAgent(tx, session, target, true);
      const row = (await lockedRows(tx, session, sql`r.id = ${reviewId}`)).at(0);
      if (!row) throw new ApiError('NOT_FOUND');
      if (row.status !== 'pending') throw new ApiError('CONFLICT');
      // Checked only when it pushes: the sync row last, after the rows and audit this change writes.
      sync.expectAgentMark(tx, session.tenantId, target);
      // Before --apply (no position yet) decisions are recorded only; the migration reads them.
      const migrated = agent.position_tier !== null;
      if (row.kind === 'widened') {
        if (migrated) throw new ApiError('CONFLICT');
        if (decision === 'drop' && !remedy) throw new ApiError('BAD_REQUEST');
        if (remedy) await checkRemedies(tx, session, [{ ...row, status: 'dropped', remedy, decided_by: session.userId }]);
      } else if (remedy) {
        throw new ApiError('BAD_REQUEST');
      }
      if (decision === 'confirm') await refuseWhileComputerUse(tx, session);
      let regrant = false;
      if (migrated && decision === 'confirm' && row.kind === 'approve_grant' && (row.subject === 'user' || row.subject === 'group')) {
        // A3 approval is never granted: the same subject gets an assign exception (extra_assign).
        await sql`delete from agent_grants where tenant_id = ${session.tenantId} and agent_id = ${row.agent_id}
          and subject = ${row.subject} and subject_id = ${row.subject_id}`.execute(tx);
        await sql`insert into agent_grants (tenant_id, agent_id, subject, subject_id, level)
          values (${session.tenantId}, ${row.agent_id}, ${row.subject}, ${row.subject_id}, 'assign')`.execute(tx);
        regrant = true;
      } else if (migrated && decision === 'confirm' && row.kind === 'channel_grant') {
        if (agent.channel_scope_id !== null && agent.channel_scope_id !== row.subject_id) throw new ApiError('CONFLICT');
        if (agent.channel_scope_id === null) {
          await requireChannel(tx, session, row.subject_id);
          await sql`update agents set channel_scope_id = ${row.subject_id}, updated_at = now()
            where tenant_id = ${session.tenantId} and id = ${row.agent_id}`.execute(tx);
          await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'agent.updated',
            objectId: row.agent_id, metadata: { fields: ['channel_scope_id'] } });
          regrant = true;
        }
      }
      await decide(tx, session, row, decision, remedy ?? null, null);
      if (regrant) await pushOrUnavailable(tx, session.tenantId, { type: 'agent', id: row.agent_id });
      return toReview((await readReviews(tx, session, [reviewId]))[0]);
    }));
    await sync.flush(session.tenantId, [{ type: 'agent', id: target }]);
    return c.json(review);
  });

  // A group `<rule>:<tier>`: every pending widened row of it, of agents not migrated yet, in one batch. A drop takes
  // exclude or position (a channel scope is chosen per agent, row by row).
  routes.post(d1ReviewPaths.decideGroup(':key').replace(/^\/api/, ''), async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const key = d1ReviewGroupKey.safeParse(c.req.param('key'));
    if (!key.success) throw new ApiError('NOT_FOUND');
    const { decision, remedy } = await parse(c.req.raw, d1ReviewDecision);
    if (decision === 'drop' ? !remedy || remedy.kind === 'channel_scope' : remedy) throw new ApiError('BAD_REQUEST');
    const items = await run(session, async (tx) => {
      await requireAdmin(tx, session);
      const agentIds = (await sql<{ agent_id: string }>`select distinct agent_id from d1_review
        where tenant_id = ${session.tenantId} and group_key = ${key.data} and status = 'pending' and kind = 'widened'
        order by agent_id`.execute(tx)).rows.map((row) => row.agent_id);
      const open: string[] = [];
      for (const agentId of agentIds) if ((await managedAgent(tx, session, agentId, true)).position_tier === null) open.push(agentId);
      const rows = (await lockedRows(tx, session, sql`r.group_key = ${key.data} and r.status = 'pending'
        and r.kind = 'widened' and r.agent_id = any(${open}::text[])`));
      if (rows.length === 0) throw new ApiError('NOT_FOUND');
      if (remedy) await checkRemedies(tx, session, rows.map((row) => ({ ...row, status: 'dropped' as const, remedy, decided_by: session.userId })));
      if (decision === 'confirm') await refuseWhileComputerUse(tx, session);
      const batchId = 'bat_' + randomUUID().replaceAll('-', '');
      for (const row of rows) await decide(tx, session, row, decision, remedy ?? null, batchId);
      return (await readReviews(tx, session, rows.map((row) => row.id))).map(toReview);
    });
    return c.json(d1ReviewList.parse({ items }));
  });

  // ---- Groups (admins only)

  routes.get('/groups', async (c) => {
    const session = c.get('session');
    const items = await run(session, async (tx) => {
      await requireAdmin(tx, session);
      return readGroups(tx, session);
    });
    return c.json(groupList.parse({ items }));
  });

  const memberCheck = async (tx: DbTransaction, session: DbSession, userIds: readonly string[]) => {
    if (userIds.length === 0) return;
    const rows = await tx.selectFrom('member').select('userId').where('organizationId', '=', session.tenantId)
      .where('userId', 'in', [...userIds]).execute();
    if (rows.length !== new Set(userIds).size) throw new ApiError('BAD_REQUEST');
  };

  routes.post('/groups', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const input = await parse(c.req.raw, groupCreate);
    const id = 'grp_' + randomUUID();
    const group = await run(session, async (tx) => {
      await requireAdmin(tx, session);
      const members = [...new Set(input.member_ids)];
      await memberCheck(tx, session, members);
      // The same rule as adding someone to a group that exists: people put in wait while the caller's Computer Use may run.
      if (members.length > 0) await refuseWhileComputerUse(tx, session);
      await sql`insert into groups (id, tenant_id, name, created_by) values (${id}, ${session.tenantId}, ${input.name}, ${session.userId})`
        .execute(tx);
      for (const userId of members) {
        await sql`insert into group_members (tenant_id, group_id, user_id) values (${session.tenantId}, ${id}, ${userId})`.execute(tx);
      }
      await sync.markPending(tx, session.tenantId, [{ type: 'group', id }]);
      await audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'group.created', objectId: id,
        metadata: { member_count: members.length },
      });
      return (await readGroups(tx, session, id))[0];
    });
    await sync.flush(session.tenantId, [{ type: 'group', id }]);
    return c.json(group, 201);
  });

  const changeMember = async (session: DbSession, groupId: string, userId: string, add: boolean) => {
    const [changed, group] = await run(session, async (tx) => {
      await requireAdmin(tx, session);
      if ((await readGroups(tx, session, groupId)).length === 0) throw new ApiError('NOT_FOUND');
      if (add) {
        await memberCheck(tx, session, [userId]);
        await refuseWhileComputerUse(tx, session);
      } else if (await groupIsExcluded(tx, session, groupId)) {
        await refuseWhileComputerUse(tx, session);
      }
      const result = add
        ? await sql`insert into group_members (tenant_id, group_id, user_id) values (${session.tenantId}, ${groupId}, ${userId})
            on conflict do nothing`.execute(tx)
        : await sql`delete from group_members where tenant_id = ${session.tenantId} and group_id = ${groupId}
            and user_id = ${userId}`.execute(tx);
      const changed = Number(result.numAffectedRows ?? 0n) > 0;
      if (changed) {
        await sync.markPending(tx, session.tenantId, [{ type: 'group', id: groupId }]);
        await audit.record(tx, {
          tenantId: session.tenantId, actorId: session.userId, action: add ? 'group.member_added' : 'group.member_removed',
          objectId: groupId, metadata: { member_id: userId },
        });
      }
      return [changed, (await readGroups(tx, session, groupId))[0]] as const;
    });
    if (changed) await sync.flush(session.tenantId, [{ type: 'group', id: groupId }]);
    return [changed, group] as const;
  };

  routes.post('/groups/:id/members', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const { user_id: userId } = await parse(c.req.raw, groupMemberAdd);
    const [changed, group] = await changeMember(session, param(c.req.param('id')), userId, true);
    return c.json(group, changed ? 201 : 200);
  });

  routes.delete('/groups/:id/members/:userId', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const userId = UserId.safeParse(c.req.param('userId'));
    if (!userId.success) throw new ApiError('NOT_FOUND');
    const [, group] = await changeMember(session, param(c.req.param('id')), userId.data, false);
    return c.json(group);
  });

  return routes;
}

