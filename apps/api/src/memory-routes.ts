import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { sql } from 'kysely';
import { AgentId } from '@brain-ripple/contracts';
import { finalTaskStatuses } from '@brain-ripple/contracts/a2a';
import {
  MemoryId, memoryAgentMax, memoryApiPaths, memoryBodyTooLong, memoryBridgeSave, memoryBridgeSaveResult, memoryBridgeSearch,
  memoryBridgeSearchResult, memoryCleanText, memoryConfirm, memoryContentRefusal, memoryCreate, memoryList, memoryListQuery,
  memoryOrigins, memoryPinnedMaxBytes, memoryRecord, memoryRefusalMessages, memorySearchMax, memoryTaskSaveMax, memoryToolCode,
  memoryToolIsInternal, memoryUpdate,
} from '@brain-ripple/contracts/memory';
import type {
  BridgeTaskMemory, MemoryBridgeSaveResult, MemoryBridgeSearchResult, MemoryList, MemoryRecord, MemoryRefusal,
} from '@brain-ripple/contracts/memory';
import { bridgePaths } from '@brain-ripple/contracts/bridge';
import { dataLevel as dataLevelSchema, dataLevelRank } from '@brain-ripple/contracts/policy';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import { masked } from '@brain-ripple/audit';
import type { z } from 'zod';
import type { Audit } from './audit-port.ts';
import { refusePromptWhileComputerUse } from './computer-use-guard.ts';
import type { DbSession, DbTransaction } from './db.ts';
import { ApiError, readBody } from './http.ts';
import { taskToolCallLimit } from './kb-routes.ts';
import { maxData, readTaskRow } from './orchestration.ts';
import type { Orchestrator, TaskRow } from './orchestration.ts';
import type { RateLimiter } from './rate-limit.ts';
import { raiseTaskLevel } from './task-levels.ts';

const levels = dataLevelSchema.options;

interface MemoryRow {
  id: string;
  agent_id: string;
  body: string;
  pinned: boolean;
  status: 'active' | 'pending';
  written_by: 'owner' | 'agent';
  data_level: DataLevel;
  source_task_id: string | null;
  source_channel_id: string | null;
  source_work_item_id: string | null;
  external: string[];
  created_at: Date;
  updated_at: Date;
}
const memoryColumns = sql`m.id, m.agent_id, m.body, m.pinned, m.status, m.written_by, m.data_level, m.source_task_id,
  m.source_channel_id, m.source_work_item_id, m.external, m.created_at, m.updated_at`;

/** Search terms as the knowledge search makes them (kb.ts): lower case, split on spaces, at most 8. */
export function memoryTerms(query: string) {
  return query.toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
}
export function memoryIndexed(terms: readonly string[]) {
  return sql`m.grams @> (select coalesce(array_agg(distinct g), '{}') from unnest(${terms}::text[]) t,
      unnest(br_kb_bigrams(t)) g)`;
}
export function memoryHas(body: string, terms: readonly string[]) {
  const lower = body.toLowerCase();
  return terms.every((term) => lower.includes(term));
}

/** UTF-8 bytes, as octet_length counts them. */
const bytes = (text: string) => Buffer.byteLength(text, 'utf8');

export class AgentMemory {
  private readonly o: Orchestrator;
  private readonly audit: Audit;

  constructor(orchestrator: Orchestrator, audit: Audit) {
    this.o = orchestrator;
    this.audit = audit;
  }

  /**
   * MM-7: why a note's text may not be kept, or null. The add, the edit, the save during a task and the confirm all ask
   * this, with the cleaned text. First the contract's checks, then what the stored-secret mask finds. The
   * mask gets the text as it is: it also looks at it without invisible characters.
   */
  contentRefusal(body: string) {
    return memoryContentRefusal(body) ?? (masked(this.o.maskEngineOutput(body).counts) ? 'secret' : null);
  }

  /** The asker's own Agent, locked; anyone else's, a 幕僚 Agent or none → 404 (same answer for all three). */
  private async ownAgent(tx: DbTransaction, session: DbSession, agentId: string) {
    const row = (await sql<{ id: string; owner_id: string | null; kind: string }>`select id, owner_id, kind from agents
      where tenant_id = ${session.tenantId} and id = ${agentId} for update`.execute(tx)).rows.at(0);
    if (row?.kind === 'staff' || row?.owner_id !== session.userId) throw new ApiError('NOT_FOUND');
    return row;
  }

  async ceiling(tx: DbTransaction, session: DbSession): Promise<DataLevel> {
    for (const level of [...levels].reverse()) {
      if (await this.o.mayRead(tx, session, level)) return level;
    }
    return 'public';
  }

  private async pinnedBytes(tx: DbTransaction, session: DbSession, agentId: string, except?: string) {
    const row = (await sql<{ n: number }>`select coalesce(sum(octet_length(m.body)), 0)::int as n from agent_memories m
      where m.tenant_id = ${session.tenantId} and m.agent_id = ${agentId} and m.pinned
        ${except ? sql`and m.id <> ${except}` : sql``}`.execute(tx)).rows.at(0);
    return row?.n ?? 0;
  }

  private async noteRow(tx: DbTransaction, session: DbSession, id: string, lock = false) {
    return (await sql<MemoryRow>`select ${memoryColumns} from agent_memories m
      where m.tenant_id = ${session.tenantId} and m.id = ${id} ${lock ? sql`for update` : sql``}`.execute(tx)).rows.at(0);
  }

  /**
   * A note the asker owns, with its Agent locked first (lock order), then the note. Else 404. `readable`: also 404 for
   * a note above the level the owner may read now (新風險 2: counted, not shown), so an id kept from before a demotion
   * cannot edit, pin or confirm it and get the text back. Delete and reject do not ask: removing shows nothing.
   */
  private async ownNote(tx: DbTransaction, session: DbSession, id: string, readable = true) {
    const seen = await this.noteRow(tx, session, id);
    if (!seen) throw new ApiError('NOT_FOUND');
    await this.ownAgent(tx, session, seen.agent_id);
    const row = await this.noteRow(tx, session, id, true);
    if (!row) throw new ApiError('NOT_FOUND');
    if (readable && dataLevelRank[row.data_level] > dataLevelRank[await this.ceiling(tx, session)]) {
      throw new ApiError('NOT_FOUND');
    }
    return row;
  }

  /** The source as the owner may see it now: a task title only while they still read that task (新風險 4). */
  private async records(tx: DbTransaction, session: DbSession, rows: readonly MemoryRow[], ceiling: DataLevel) {
    const titles = new Map<string, string | null>();
    for (const taskId of new Set(rows.flatMap((row) => row.source_task_id ?? []))) {
      const task = await readTaskRow(tx, session, taskId);
      const level = task ? maxData(task.data_level, task.kb_level ?? 'public') : undefined;
      titles.set(taskId, task && level && dataLevelRank[level] <= dataLevelRank[ceiling] ? task.handoff.task.title : null);
    }
    const channelIds = [...new Set(rows.flatMap((row) => row.source_channel_id ?? []))];
    const channels = new Map(channelIds.length === 0 ? [] : (await sql<{ id: string; name: string }>`select id, name
      from channels where tenant_id = ${session.tenantId} and id = any(${channelIds}::text[])`.execute(tx)).rows
      .map((row) => [row.id, row.name]));
    return rows.map((row): MemoryRecord => memoryRecord.parse({
      id: row.id,
      agent_id: row.agent_id,
      body: row.body,
      pinned: row.pinned,
      status: row.status,
      written_by: row.written_by,
      data_level: row.data_level,
      source: {
        task_id: row.source_task_id,
        task_title: row.source_task_id ? titles.get(row.source_task_id) ?? null : null,
        channel_id: row.source_channel_id,
        channel_name: row.source_channel_id ? channels.get(row.source_channel_id) ?? null : null,
        work_item_id: row.source_work_item_id,
        external: row.external,
      },
      created_at: row.created_at.toISOString(),
      updated_at: row.updated_at.toISOString(),
    }));
  }

  private async refuse(tx: DbTransaction, session: DbSession, agentId: string, reason: MemoryRefusal): Promise<never> {
    // AI-7: codes and ids only. The refused text is not kept anywhere.
    await this.audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'memory.refused',
      objectId: agentId, metadata: { agent_id: agentId, reason, task_id: null } });
    throw new RefusedNote(reason);
  }

  async list(tx: DbTransaction, session: DbSession, agentId: string, query: z.output<typeof memoryListQuery>): Promise<MemoryList> {
    await this.ownAgent(tx, session, agentId);
    const ceiling = await this.ceiling(tx, session);
    const all = (await sql<MemoryRow>`select ${memoryColumns} from agent_memories m
      where m.tenant_id = ${session.tenantId} and m.agent_id = ${agentId}
      order by m.pinned desc, m.created_at desc, m.id`.execute(tx)).rows;
    const shown = all.filter((row) => dataLevelRank[row.data_level] <= dataLevelRank[ceiling]);
    const terms = memoryTerms(query.q);
    let picked = shown.filter((row) => (query.status === undefined || row.status === query.status)
      && (query.pinned === undefined || row.pinned === query.pinned));
    if (terms.length > 0) {
      const hits = new Set((await sql<{ id: string }>`select m.id from agent_memories m
        where m.tenant_id = ${session.tenantId} and m.agent_id = ${agentId} and ${memoryIndexed(terms)}`.execute(tx)).rows
        .map((row) => row.id));
      picked = picked.filter((row) => hits.has(row.id) && memoryHas(row.body, terms)).slice(0, memorySearchMax);
    }
    return memoryList.parse({
      items: await this.records(tx, session, picked, ceiling),
      pending_count: shown.filter((row) => row.status === 'pending').length,
      total: shown.length,
      pinned_bytes: all.filter((row) => row.pinned).reduce((sum, row) => sum + bytes(row.body), 0),
      hidden_above_level: all.length - shown.length,
      max_data_level: ceiling,
    });
  }

  async create(tx: DbTransaction, session: DbSession, agentId: string, input: z.output<typeof memoryCreate>) {
    await this.ownAgent(tx, session, agentId);
    const ceiling = await this.ceiling(tx, session);
    if (dataLevelRank[input.data_level] > dataLevelRank[ceiling]) await this.refuse(tx, session, agentId, 'not_allowed');
    const unfit = this.contentRefusal(input.body);
    if (unfit) await this.refuse(tx, session, agentId, unfit);
    const count = (await sql<{ n: number }>`select count(*)::int as n from agent_memories m
      where m.tenant_id = ${session.tenantId} and m.agent_id = ${agentId}`.execute(tx)).rows.at(0)?.n ?? 0;
    if (count >= memoryAgentMax) await this.refuse(tx, session, agentId, 'agent_full');
    const pinned = input.pinned ?? false;
    if (pinned && await this.pinnedBytes(tx, session, agentId) + bytes(input.body) > memoryPinnedMaxBytes) {
      await this.refuse(tx, session, agentId, 'pinned_full');
    }
    await refusePromptWhileComputerUse(tx, session, [agentId]);
    const id = 'mem_' + randomUUID();
    await sql`insert into agent_memories (id, tenant_id, agent_id, owner_id, body, pinned, status, written_by, data_level)
      values (${id}, ${session.tenantId}, ${agentId}, ${session.userId}, ${input.body}, ${pinned}, 'active', 'owner',
        ${input.data_level})`.execute(tx);
    await this.audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'memory.created',
      objectId: id, metadata: { agent_id: agentId, task_id: null, status: 'active', external: [], written_by: 'owner' } });
    const row = await this.noteRow(tx, session, id);
    if (!row) throw new ApiError('NOT_FOUND');
    return (await this.records(tx, session, [row], ceiling))[0];
  }

  async update(tx: DbTransaction, session: DbSession, id: string, input: z.output<typeof memoryUpdate>) {
    const row = await this.ownNote(tx, session, id);
    if (row.status === 'pending') throw new ApiError('BAD_REQUEST', '待確認的記憶請先確認或拒絕。');
    if (row.updated_at.getTime() !== Date.parse(input.updated_at)) throw new ApiError('CONFLICT');
    const body = input.body ?? row.body;
    const pinned = input.pinned ?? row.pinned;
    const unfit = input.body === undefined ? null : this.contentRefusal(input.body);
    if (unfit) await this.refuse(tx, session, row.agent_id, unfit);
    if (pinned && (input.body !== undefined || !row.pinned)
      && await this.pinnedBytes(tx, session, row.agent_id, id) + bytes(body) > memoryPinnedMaxBytes) {
      await this.refuse(tx, session, row.agent_id, 'pinned_full');
    }
    if (body !== row.body || (pinned && !row.pinned)) await refusePromptWhileComputerUse(tx, session, [row.agent_id]);
    await sql`update agent_memories set body = ${body}, pinned = ${pinned}, updated_at = now()
      where tenant_id = ${session.tenantId} and id = ${id}`.execute(tx);
    const actions = [
      ...(input.body !== undefined && body !== row.body ? ['memory.updated'] : []),
      ...(pinned !== row.pinned ? [pinned ? 'memory.pinned' : 'memory.unpinned'] : []),
    ];
    for (const action of actions.length > 0 ? actions : ['memory.updated']) {
      await this.audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action, objectId: id,
        metadata: { agent_id: row.agent_id } });
    }
    return this.reread(tx, session, id);
  }

  async remove(tx: DbTransaction, session: DbSession, id: string, action: 'memory.deleted' | 'memory.rejected') {
    const row = await this.ownNote(tx, session, id, false);
    if (action === 'memory.rejected' && row.status !== 'pending') throw new ApiError('NOT_FOUND');
    await sql`delete from agent_memories where tenant_id = ${session.tenantId} and id = ${id}`.execute(tx);
    await this.audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action, objectId: id,
      metadata: { agent_id: row.agent_id } });
  }

  async confirm(tx: DbTransaction, session: DbSession, id: string, input: z.output<typeof memoryConfirm>) {
    const row = await this.ownNote(tx, session, id);
    if (row.status !== 'pending') throw new ApiError('NOT_FOUND');
    if (row.updated_at.getTime() !== Date.parse(input.updated_at)) throw new ApiError('CONFLICT');
    // Last, so only the owner of a note they may read learns why. A refused note stays pending, its text as it was.
    const unfit = this.contentRefusal(memoryCleanText(row.body));
    if (unfit) await this.refuse(tx, session, row.agent_id, unfit);
    await refusePromptWhileComputerUse(tx, session, [row.agent_id]);
    await sql`update agent_memories set status = 'active', updated_at = now()
      where tenant_id = ${session.tenantId} and id = ${id}`.execute(tx);
    await this.audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'memory.confirmed',
      objectId: id, metadata: { agent_id: row.agent_id } });
    return this.reread(tx, session, id);
  }

  // ---- a3: a running task's Bridge (save, search) and the claim ------------------------------------------------

  /**
   * MM-1, MM-3, MM-9: whether this task may use its Agent's memory at all. The asker is the Agent's owner and the
   * Bridge's (the claim takes only the Bridge owner's own tasks, but this does not lean on that: 新風險 1); not a
   * 幕僚 Agent; the work came from an allowed origin. Ids come from the task and the agents row, never the request.
   * (W-5, N-1): never a reply task: its origin_user_id is the asked Agent's owner, though somebody else asked.
   */
  async taskGate(tx: DbTransaction, session: DbSession, task: TaskRow, lock = false) {
    const agent = (await sql<{ id: string; owner_id: string | null; kind: string }>`select id, owner_id, kind from agents
      where tenant_id = ${session.tenantId} and id = ${task.agent_id} ${lock ? sql`for update` : sql``}`.execute(tx)).rows.at(0);
    return Boolean(agent && task.origin !== 'a2a' && agent.kind !== 'staff' && agent.owner_id === task.origin_user_id
      && task.origin_user_id === session.userId && task.work_origin && memoryOrigins.includes(task.work_origin));
  }

  /**
   * MM-2: where this task's answer may go. Work tied to a channel (a channel @, or anything whose result or context is
   * a channel, a schedule's included) reads only notes from that same channel, or notes the owner wrote, also when it
   * carries a work item. Work with a work item and no channel reads notes from that work item, or notes the owner
   * wrote. An Agent DM with neither reads all of them.
   */
  scope(task: TaskRow) {
    const channelId = this.o.resultChannel(task) ?? task.handoff.context.channel_id ?? null;
    const workItemId = task.handoff.context.work_item_id ?? null;
    return { channelId, workItemId, limited: channelId !== null || workItemId !== null };
  }
  private scoped(task: TaskRow) {
    const { channelId, workItemId, limited } = this.scope(task);
    if (!limited) return sql``;
    return sql`and (m.written_by = 'owner'
      or ${channelId ? sql`m.source_channel_id = ${channelId}` : sql`m.source_work_item_id = ${workItemId}`})`;
  }
  private taskLevel(task: TaskRow) {
    return maxData(task.data_level, task.kb_level ?? 'public');
  }

  private async externalCodes(tx: DbTransaction, session: DbSession, task: TaskRow, toolsUsed: readonly string[] | undefined) {
    const codes = new Set<string>();
    if (task.work_origin === 'webhook') codes.add('webhook');
    if (toolsUsed === undefined) codes.add('no_tool_record');
    for (const tool of toolsUsed ?? []) if (!memoryToolIsInternal(tool)) codes.add(memoryToolCode(tool));
    if (task.drive_touched) codes.add('drive');
    const { channelId } = this.scope(task);
    if (channelId) {
      const { rows } = await sql<{ has_guest: boolean | null }>`select br_memory_channel_has_guest(${channelId}) as has_guest`
        .execute(tx);
      // Only a readable channel with no guests may skip confirmation.
      if (rows[0]?.has_guest !== false) codes.add('guest_channel');
    }
    // Someone else's Agent anywhere on the chain.
    const agents = task.handoff.chain.flatMap((link) => link.kind === 'agent' ? [link.id] : []);
    const own = agents.length === 0 || (await sql<{ own: boolean }>`select coalesce(bool_and(br_owns_agent(${session.tenantId},
      a)), false) as own from unnest(${agents}::text[]) a`.execute(tx)).rows.some((row) => row.own);
    if (!own) codes.add('a2a');
    if (await this.dispatchedByAgent(tx, session, task)) codes.add('dispatched');
    return [...codes].slice(0, 16);
  }

  /**
   * The task is for a dispatch card an Agent sent out: its words are that Agent's and may carry what it read outside. True
   * when the card cannot be read. A card a person sent out is that person's own words.
   */
  private async dispatchedByAgent(tx: DbTransaction, session: DbSession, task: TaskRow) {
    const entry = task.handoff.entry;
    const cardId = task.dispatch_card_id ?? (entry?.kind === 'dispatch' ? entry.card_id : null);
    if (cardId === null) return false;
    const { rows } = await sql<{ by_person: boolean }>`select dispatcher_kind = 'user' and parent_task_id is null as by_person
      from dispatch_cards where tenant_id = ${session.tenantId} and id = ${cardId}`.execute(tx);
    return rows.at(0)?.by_person !== true;
  }

  private async refuseTask(tx: DbTransaction, session: DbSession, task: TaskRow, reason: MemoryRefusal) {
    // AI-7: the reason and the task id only, never the text that was refused.
    await this.audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'memory.refused',
      objectId: task.agent_id, metadata: { agent_id: task.agent_id, reason, task_id: task.id } });
    return memoryBridgeSaveResult.parse({ outcome: 'refused', reason });
  }

  /** Spec 第 3 節 存記憶的檢查順序 2–8 (1 is the route's claimedTask). Every refusal is audited and answers 200. */
  async bridgeSave(tx: DbTransaction, session: DbSession, task: TaskRow, raw: unknown): Promise<MemoryBridgeSaveResult> {
    const parsed = memoryBridgeSave.safeParse(raw);
    // A body over a limit, raw or once cleaned (and nothing else wrong), is a refusal the Agent can explain; any other bad
    // shape is a bad request. Nothing of the long body is kept, and one over the raw limit is not cleaned.
    const tooLong = !parsed.success && typeof raw === 'object' && raw !== null && 'body' in raw && typeof raw.body === 'string'
      && memoryBodyTooLong(raw.body)
      && memoryBridgeSave.safeParse({ ...raw, body: '-' }).success;
    if (!parsed.success && !tooLong) throw new ApiError('BAD_REQUEST');
    if (!await this.taskGate(tx, session, task, true)) return this.refuseTask(tx, session, task, 'not_allowed');
    // What a run learned by looking colleagues up is not kept.
    if (task.people_touched) return this.refuseTask(tx, session, task, 'not_allowed');
    const level = this.taskLevel(task);
    if (dataLevelRank[level] >= dataLevelRank.confidential) return this.refuseTask(tx, session, task, 'confidential');
    if (!parsed.success) return this.refuseTask(tx, session, task, 'body_too_long');
    const input = parsed.data;
    const unfit = this.contentRefusal(input.body);
    if (unfit) return this.refuseTask(tx, session, task, unfit);
    const saves = (await sql<{ n: number }>`select memory_saves::int as n from agent_tasks
      where tenant_id = ${session.tenantId} and id = ${task.id}`.execute(tx)).rows.at(0)?.n ?? memoryTaskSaveMax;
    if (saves >= memoryTaskSaveMax) return this.refuseTask(tx, session, task, 'task_limit');
    const count = (await sql<{ n: number }>`select count(*)::int as n from agent_memories m
      where m.tenant_id = ${session.tenantId} and m.agent_id = ${task.agent_id}`.execute(tx)).rows.at(0)?.n ?? 0;
    if (count >= memoryAgentMax) return this.refuseTask(tx, session, task, 'agent_full');
    const external = await this.externalCodes(tx, session, task, input.tools_used);
    const status = external.length > 0 ? 'pending' : 'active';
    const { channelId, workItemId } = this.scope(task);
    const entry = task.handoff.entry;
    const messageId = entry?.kind === 'channel' ? entry.message_id : task.message_id ?? null;
    const id = 'mem_' + randomUUID();
    await sql`insert into agent_memories (id, tenant_id, agent_id, owner_id, body, status, written_by, data_level,
        source_task_id, source_channel_id, source_work_item_id, source_message_id, external, from_limited,
        from_local)
      values (${id}, ${session.tenantId}, ${task.agent_id}, ${task.origin_user_id}, ${input.body}, ${status}, 'agent',
        ${level}, ${task.id}, ${channelId}, ${workItemId}, ${messageId}, ${external}::text[],
        ${(task.limited_touched ?? false) || (task.local_touched ?? false)},
        ${(task.local_touched ?? false) || (task.local_notes_read ?? false)})`.execute(tx);
    await sql`update agent_tasks set memory_saves = memory_saves + 1
      where tenant_id = ${session.tenantId} and id = ${task.id}`.execute(tx);
    await this.audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'memory.created',
      objectId: id, metadata: { agent_id: task.agent_id, task_id: task.id, status, written_by: 'agent',
        // Tool codes are already of identifier shape (memoryToolCode), as the audit schema takes them.
        external } });
    return memoryBridgeSaveResult.parse({ outcome: 'saved', id, status });
  }

  async bridgeSearch(tx: DbTransaction, session: DbSession, task: TaskRow, raw: unknown): Promise<MemoryBridgeSearchResult> {
    const parsed = memoryBridgeSearch.safeParse(raw);
    if (!parsed.success) throw new ApiError('BAD_REQUEST');
    if (!await this.taskGate(tx, session, task)) {
      return memoryBridgeSearchResult.parse({ outcome: 'refused', reason: 'not_allowed' });
    }
    const terms = memoryTerms(parsed.data.query);
    if (terms.length === 0) return memoryBridgeSearchResult.parse({ outcome: 'found', items: [] });
    const levels = dataLevelSchema.options.filter((l) => dataLevelRank[l] <= dataLevelRank[this.taskLevel(task)]);
    const rows = (await sql<MemoryRow & { from_limited: boolean; from_local: boolean }>`select ${memoryColumns}, m.from_limited,
        m.from_local
      from agent_memories m
      where m.tenant_id = ${session.tenantId} and m.agent_id = ${task.agent_id} and m.status = 'active'
        and m.data_level = any(${levels}::text[]) ${this.scoped(task)} and ${memoryIndexed(terms)}
      order by m.pinned desc, m.updated_at desc, m.id`.execute(tx)).rows;
    const hits = rows.filter((row) => memoryHas(row.body, terms)).slice(0, parsed.data.limit);
    await raiseTaskLevel(tx, session, task, { limited: hits.some((row) => row.from_limited),
      localNotes: hits.some((row) => row.from_local) });
    return memoryBridgeSearchResult.parse({
      outcome: 'found',
      items: hits.map((row) => ({ id: row.id, body: row.body, data_level: row.data_level, written_by: row.written_by })),
    });
  }

  /** The claim's bridgeTask.memory: tools on, and the pinned notes within the task's level and scope. Else none. */
  async claimMemory(tx: DbTransaction, session: DbSession, task: TaskRow, level: DataLevel): Promise<BridgeTaskMemory | undefined> {
    if (!await this.taskGate(tx, session, task)) return undefined;
    const levels = dataLevelSchema.options.filter((l) => dataLevelRank[l] <= dataLevelRank[level]);
    const pinned = (await sql<{ id: string; body: string; from_limited: boolean; from_local: boolean }>`select m.id, m.body,
        m.from_limited, m.from_local
      from agent_memories m
      where m.tenant_id = ${session.tenantId} and m.agent_id = ${task.agent_id} and m.status = 'active' and m.pinned
        and m.data_level = any(${levels}::text[]) ${this.scoped(task)}
      order by m.created_at, m.id limit ${memoryAgentMax}`.execute(tx)).rows;
    await raiseTaskLevel(tx, session, task, { limited: pinned.some((row) => row.from_limited),
      localNotes: pinned.some((row) => row.from_local) });
    return { tools: true, pinned: pinned.map(({ id, body }) => ({ id, body })) };
  }

  private async reread(tx: DbTransaction, session: DbSession, id: string) {
    const row = await this.noteRow(tx, session, id);
    if (!row) throw new ApiError('NOT_FOUND');
    return (await this.records(tx, session, [row], await this.ceiling(tx, session)))[0];
  }
}

export class RefusedNote extends Error {
  readonly reason: MemoryRefusal;

  constructor(reason: MemoryRefusal) {
    super(memoryRefusalMessages[reason]);
    this.reason = reason;
  }
}

export function memoryRoutes({ memory, orchestrator: o, limiter }: {
  memory: AgentMemory; orchestrator: Orchestrator; limiter: RateLimiter;
}) {
  const routes = new Hono<{ Variables: { session: DbSession } }>();
  const takeSlot = (session: DbSession) => {
    if (!limiter.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
  };
  const param = <T extends z.ZodType<string>>(schema: T, value: string | undefined) => {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new ApiError('NOT_FOUND');
    return parsed.data;
  };
  const input = async <T extends z.ZodType>(schema: T, request: Request): Promise<z.output<T>> => {
    const parsed = schema.safeParse(await readBody(request));
    if (!parsed.success) throw new ApiError('BAD_REQUEST');
    return parsed.data;
  };
  const strip = (path: string) => path.slice('/api'.length);
  /**
   * A refusal is audited, so its transaction commits and the route answers 400 with the fixed sentence afterwards.
   * Anything else rolls back as usual.
   */
  const run = async <T>(session: DbSession, work: (tx: DbTransaction) => Promise<T>) => {
    const done = await o.run(session, async (tx): Promise<{ ok: true; value: T } | { ok: false; refused: RefusedNote }> => {
      try {
        return { ok: true, value: await work(tx) };
      } catch (error) {
        if (error instanceof RefusedNote) return { ok: false, refused: error };
        throw error;
      }
    });
    if (!done.ok) throw new ApiError('BAD_REQUEST', done.refused.message);
    return done.value;
  };

  routes.get(strip(memoryApiPaths.list(':agentId')), async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const agentId = param(AgentId, c.req.param('agentId'));
    const query = memoryListQuery.safeParse(c.req.query());
    if (!query.success) throw new ApiError('BAD_REQUEST');
    return c.json(await o.run(session, (tx) => memory.list(tx, session, agentId, query.data)));
  });

  routes.post(strip(memoryApiPaths.list(':agentId')), async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const agentId = param(AgentId, c.req.param('agentId'));
    const body = await input(memoryCreate, c.req.raw);
    return c.json(await run(session, (tx) => memory.create(tx, session, agentId, body)), 201);
  });

  routes.patch(strip(memoryApiPaths.memory(':id')), async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const id = param(MemoryId, c.req.param('id'));
    const body = await input(memoryUpdate, c.req.raw);
    return c.json(await run(session, (tx) => memory.update(tx, session, id, body)));
  });

  routes.delete(strip(memoryApiPaths.memory(':id')), async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const id = param(MemoryId, c.req.param('id'));
    await o.run(session, (tx) => memory.remove(tx, session, id, 'memory.deleted'));
    return c.body(null, 204);
  });

  routes.post(strip(memoryApiPaths.confirm(':id')), async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const id = param(MemoryId, c.req.param('id'));
    const body = await input(memoryConfirm, c.req.raw);
    return c.json(await run(session, (tx) => memory.confirm(tx, session, id, body)));
  });

  routes.post(strip(memoryApiPaths.reject(':id')), async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const id = param(MemoryId, c.req.param('id'));
    await o.run(session, (tx) => memory.remove(tx, session, id, 'memory.rejected'));
    return c.body(null, 204);
  });

  return routes;
}

const isFinal = (status: string) => (finalTaskStatuses as readonly string[]).includes(status);

export function memoryBridgeRoutes({ memory, orchestrator: o, tokenLookup }: {
  memory: AgentMemory;
  orchestrator: Orchestrator;
  tokenLookup: (token: string) => Promise<{ tenantId: string; userId: string; bridgeId: string } | null>;
}) {
  const routes = new Hono<{ Variables: { bridge: { session: DbSession; bridgeId: string } } }>();
  routes.use('*', async (c, next) => {
    const token = /^Bearer ([A-Za-z0-9_-]{32,128})$/.exec(c.req.header('authorization') ?? '')?.[1];
    if (!token) throw new ApiError('UNAUTHORIZED');
    const who = await tokenLookup(token);
    if (!who) throw new ApiError('UNAUTHORIZED');
    c.set('bridge', { session: { tenantId: who.tenantId, userId: who.userId }, bridgeId: who.bridgeId });
    await next();
  });
  const strip = (path: string) => path.slice('/api/bridge'.length);

  async function onTask<T>(bridge: { session: DbSession; bridgeId: string }, taskId: string, search: boolean,
    work: (tx: DbTransaction, task: TaskRow) => Promise<T>) {
    const { session, bridgeId } = bridge;
    if (!/^tsk_[A-Za-z0-9_-]{1,64}$/.test(taskId)) throw new ApiError('NOT_FOUND');
    const done = await o.run(session, async (tx): Promise<{ value: T } | null> => {
      const active = (await sql`select 1 from bridges where tenant_id = ${session.tenantId} and id = ${bridgeId}
        and revoked_at is null for update`.execute(tx)).rows.at(0);
      if (!active) throw new ApiError('UNAUTHORIZED');
      const task = await readTaskRow(tx, session, taskId, true);
      if (!task) throw new ApiError('NOT_FOUND');
      if (isFinal(task.status)) throw new ApiError('CONFLICT');
      if (task.claimed_by_bridge !== bridgeId) throw new ApiError('NOT_FOUND');
      // AuthzUnavailable propagates → 503 UNAVAILABLE (retryable).
      if (!await o.taskAccess(tx, session, task)) {
        await o.failForPermission(tx, session, task);
        return null;
      }
      if (search) {
        const used = (await sql<{ calls: number }>`update agent_tasks set tool_calls = tool_calls + 1
          where tenant_id = ${session.tenantId} and id = ${taskId} returning tool_calls as calls`.execute(tx)).rows.at(0)?.calls ?? 0;
        if (used > taskToolCallLimit) throw new ApiError('RATE_LIMITED');
      }
      return { value: await work(tx, task) };
    });
    if (!done) throw new ApiError('FORBIDDEN');
    return done.value;
  }

  routes.post(strip(bridgePaths.memorySave(':taskId')), async (c) => {
    const raw = await readBody(c.req.raw);
    return c.json(await onTask(c.get('bridge'), c.req.param('taskId') ?? '', false,
      (tx, task) => memory.bridgeSave(tx, c.get('bridge').session, task, raw)));
  });

  routes.post(strip(bridgePaths.memorySearch(':taskId')), async (c) => {
    const raw = await readBody(c.req.raw);
    return c.json(await onTask(c.get('bridge'), c.req.param('taskId') ?? '', true,
      (tx, task) => memory.bridgeSearch(tx, c.get('bridge').session, task, raw)));
  });

  return routes;
}

