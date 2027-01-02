import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { z } from 'zod';
import type { bridgeTask, DispatchBridgeEvent, DispatchRefusal, eventsResponse, heartbeatResponse } from '@brain-ripple/contracts/bridge';
import { dispatchRefusal, dispatchTargetsMax, dispatchTargetSummaryMax } from '@brain-ripple/contracts/bridge';
import {
  dispatchRedispatch, dispatchRequest, dispatchReturn, dispatchReview, dispatchSubmit, dispatchVersioned, rollupNoteUpdate,
  transferRequestCreate,
} from '@brain-ripple/contracts/dispatch';
import type { DispatchEventType } from '@brain-ripple/contracts/dispatch';
import { DispatchCardId, WorkItemId } from '@brain-ripple/contracts';
import { dataLevelRank, maxDispatchUnconfirmed, useAllows } from '@brain-ripple/contracts/policy';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import { cutText } from '@brain-ripple/contracts/text';
import type { Audit } from './audit-port.ts';
import { AuthzUnavailable } from './authz.ts';
import type { DbSession, DbTransaction } from './db.ts';
import { cardLevel, dispatchCards, guarded, loadCard, party, partyKey } from './dispatch-routes.ts';
import type { CardActor, CardRow, DispatchDeps } from './dispatch-routes.ts';
import { ApiError } from './http.ts';
import { askersOwn, localCardLimit, touchedLocal } from './local-scope.ts';
import { maxData } from './orchestration.ts';
import type { TaskRow } from './orchestration.ts';
import { agentTakeRefusal, changesWork, mayReadLevel } from './work-claims.ts';

/** The title of the work item behind a card whose words are not for everyone who sees the work item. */
const limitedTitle = '派工內容';

type Outcome = Omit<z.infer<typeof eventsResponse>['results'][number], 'index'>;
type BridgeTask = z.infer<typeof bridgeTask>;
type Updates = NonNullable<z.infer<typeof heartbeatResponse>['dispatch_updates']>;

/** Not done, and why: the event's answer. Rolls back what the event wrote. */
class Refused extends Error {
  readonly reason: DispatchRefusal;
  constructor(reason: DispatchRefusal) { super(reason); this.reason = reason; }
}

/** One event, its permission questions answered. `run` does the rest under the locks `card`, `rollup` and `cap` name. */
interface Prepared {
  cardId?: string; rollup?: string; cap?: true;
  run: (tx: DbTransaction, task: TaskRow) => Promise<Outcome>;
}
export type DispatchChecks = Map<number, Prepared>;

/** The highest level this task has read: what its Agent writes may hold that much. */
const levelOf = (task: TaskRow) => [task.kb_level, task.drive_touched ? 'confidential' as const : null]
  .reduce<DataLevel>((level, other) => other ? maxData(level, other) : level, task.data_level);
const above = (left: DataLevel, right: DataLevel) => dataLevelRank[left] > dataLevelRank[right];
const isDispatch = (event: { type: string }): event is DispatchBridgeEvent => event.type.startsWith('dispatch_');

/** An event without its type: what the person's route takes as its body. */
const fieldsOf = (event: object) => Object.fromEntries(Object.entries(event).filter(([key]) => key !== 'type'));

function parsed<T>(schema: { safeParse: (value: unknown) => { success: true; data: T } | { success: false } }, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) throw new Refused('invalid');
  return result.data;
}

/** The refusal an error stands for; undefined = not a refusal (the permission service is away, or a fault): it goes up. */
function refusalOf(error: unknown): DispatchRefusal | undefined {
  if (error instanceof Refused) return error.reason;
  if (!(error instanceof ApiError)) return undefined;
  if (error.code === 'FORBIDDEN') return 'not_allowed';
  if (error.code === 'CARD_WORDS_LIMITED') return 'local_only';
  return dispatchRefusal.safeParse(error.code.toLowerCase()).data;
}

const auditedRefusals: Partial<Record<DispatchRefusal, 'not_reviewer' | 'card_changed' | 'not_submitted' | 'reason_required' | 'not_found'>> = {
  not_allowed: 'not_reviewer', card_changed: 'card_changed', not_submitted: 'not_submitted', reason_required: 'reason_required',
  not_found: 'not_found',
};

export class DispatchBridge {
  private readonly audit: Audit;
  private readonly deps: DispatchDeps;
  private readonly cards: ReturnType<typeof dispatchCards>;

  constructor(audit: Audit, deps: DispatchDeps) {
    this.audit = audit;
    this.deps = deps;
    this.cards = dispatchCards(audit, deps);
  }

  /** Every permission question of the batch's dispatch events, before any lock. Writes nothing. */
  async prepare(tx: DbTransaction, session: DbSession, task: TaskRow, events: readonly { type: string }[]): Promise<DispatchChecks> {
    const checks: DispatchChecks = new Map();
    for (const [index, event] of events.entries()) {
      if (!isDispatch(event)) continue;
      try {
        checks.set(index, await this.one(tx, session, task, event));
      } catch (error) {
        const reason = refusalOf(error);
        if (reason === undefined) throw error;
        const cardId = 'card_id' in event ? DispatchCardId.safeParse(event.card_id).data : undefined;
        checks.set(index, { ...(cardId !== undefined && { cardId }), run: () => Promise.reject(new Refused(reason)) });
      }
    }
    return checks;
  }

  /** What a claim tells the Bridge about cards: the task's own, whom it may send one to, and those it sent out before. */
  async claimed(tx: DbTransaction, session: DbSession, task: TaskRow,
    { level, workItem, bridgeToken }: { level: DataLevel; workItem?: string | undefined; bridgeToken: string | undefined }) {
    const own = task.dispatch_card_id ? await loadCard(tx, session, task.dispatch_card_id, false) : undefined;
    const targets = await this.targets(tx, session, task, maxData(levelOf(task), level), bridgeToken);
    const dispatched = await this.dispatched(tx, session, task, level);
    const rollup = workItem === undefined ? undefined : (await sql<{ version: number }>`select version from dispatch_rollups
      where tenant_id = ${session.tenantId} and parent_work_item_id = ${workItem}`.execute(tx)).rows.at(0);
    return {
      ...(own?.assignee_kind === 'agent' && own.assignee_id === task.agent_id && { dispatch_card: { id: own.id, version: own.version } }),
      ...(targets && { dispatch_targets: targets }),
      ...(dispatched.length > 0 && { dispatched }),
      // The rollup is made, at version 1, when the first card under the item is accepted (migration 104).
      ...(workItem !== undefined && await changesWork(tx) && { dispatch_parent: { work_item_id: workItem, version: rollup?.version ?? 1 } }),
    };
  }

  /**
   * Whom this task's Agent may send a card to, at the task's level. Only a hint: each event is checked again when it comes.
   * None for work that answers in a channel, where others would read names only the asker may see.
   */
  private async targets(tx: DbTransaction, session: DbSession, task: TaskRow, level: DataLevel,
    bridgeToken: string | undefined) {
    const { access, orchestrator } = this.deps;
    if (orchestrator.resultChannel(task) !== undefined) return undefined;
    const items: NonNullable<BridgeTask['dispatch_targets']>['items'] = [];
    try {
      const usable = (await access.usable(tx, session)).filter((agent) => agent.id !== task.agent_id
        && agent.runtime === 'bridge' && useAllows(agent.my_use, 'A1'));
      const asked = usable.slice(0, 2 * dispatchTargetsMax);
      let more = asked.length < usable.length;
      for (const agent of asked) {
        if (await agentTakeRefusal(access, orchestrator, tx, session, agent.id, level) !== null) continue;
        if (items.length === dispatchTargetsMax) { more = true; break; }
        items.push({ id: agent.id, kind: agent.kind, name: agent.name,
          summary: orchestrator.cutOutsideKeys(agent.capability.summary, dispatchTargetSummaryMax, bridgeToken) });
      }
      return items.length > 0 ? { items, more } : undefined;
    } catch (error) {
      if (error instanceof AuthzUnavailable) return undefined;
      throw error;
    }
  }

  /** The cards this task already sent out, as updates() would tell them: at or below its level and readable to the asker. */
  private async dispatched(tx: DbTransaction, session: DbSession, task: TaskRow, level: DataLevel) {
    const rows = (await sql<{
      card_id: string; status: CardRow['status']; version: number; title: string; assignee_kind: 'user' | 'agent'; assignee_id: string;
      redo_count: number; data_level: DataLevel; item_level: DataLevel; return_code: Updates[number]['return_code']; note: string | null;
      from_local: boolean | null; from_limited: boolean | null; from_local_notes: boolean | null;
    }>`select c.id as card_id, c.status, c.version, w.title, c.assignee_kind, c.assignee_id, c.redo_count, c.data_level,
        w.data_level as item_level, last.return_code, last.note, last.from_local, last.from_limited,
        last.from_local_notes
      from dispatch_cards c
        join work_items w on w.tenant_id = c.tenant_id and w.id = c.work_item_id
        left join lateral (select e.return_code, e.note, e.from_local, e.from_limited, e.from_local_notes from dispatch_card_events e
          where e.tenant_id = c.tenant_id and e.card_id = c.id
          and e.type = c.status and c.status in ('returned', 'submitted') order by e.occurred_at desc, e.id desc limit 1) last on true
      where c.tenant_id = ${session.tenantId} and c.parent_task_id = ${task.id} and c.dispatcher_kind = 'agent'
        and c.dispatcher_id = ${task.agent_id} and c.origin_user_id = ${task.origin_user_id}
      order by c.created_at desc, c.id limit 50`.execute(tx)).rows;
    const out: NonNullable<BridgeTask['dispatched']> = [];
    const readable = new Map<DataLevel, boolean>();
    let local = false;
    let limited = false;
    let localNotes = false;
    for (const { assignee_kind, assignee_id, data_level, item_level, from_local, from_limited, from_local_notes, ...row } of rows) {
      const high = maxData(item_level, data_level);
      if (above(high, level)) continue;
      const reads = readable.get(high) ?? await mayReadLevel(this.deps.sync, tx, session, high);
      readable.set(high, reads);
      if (!reads) continue;
      local ||= from_local ?? false;
      limited ||= from_limited ?? false;
      localNotes ||= from_local_notes ?? false;
      out.push({ ...row, assignee: party(assignee_kind, assignee_id) });
    }
    // As on heartbeat, the receiving task inherits restrictions from the card's words.
    if (local || limited || localNotes) await sql`update agent_tasks set local_touched = local_touched or ${local},
      limited_touched = limited_touched or ${limited}, local_notes_read = local_notes_read or ${localNotes}
      where tenant_id = ${session.tenantId} and id = ${task.id}`.execute(tx);
    return out;
  }

  cardIds(checks: DispatchChecks) {
    return [...checks.values()].map((item) => item.cardId).filter((id) => id !== undefined);
  }

  async lock(tx: DbTransaction, session: DbSession, checks: DispatchChecks) {
    const all = [...checks.values()];
    const parents = all.map((item) => item.rollup).filter((id) => id !== undefined);
    if (parents.length > 0) await sql`select parent_work_item_id from dispatch_rollups where tenant_id = ${session.tenantId}
      and parent_work_item_id = any(${parents}::text[]) order by parent_work_item_id for update`.execute(tx);
    // The same lock as migration 091's card guard, held from before the cap is read to the end: two batches cannot both be third.
    if (all.some((item) => item.cap)) await sql`select pg_advisory_xact_lock(hashtextextended(
      ${'dispatch-cap:' + session.tenantId + ':' + session.userId}, 0))`.execute(tx);
  }

  /** Does one event, or undoes all of it and says why not. The task is the locked row. */
  async apply(tx: DbTransaction, session: DbSession, task: TaskRow, event: { type: string }, check: Prepared | undefined): Promise<Outcome> {
    await sql`savepoint dispatch_event`.execute(tx);
    try {
      if (!check || task.status !== 'running') throw new Refused('not_allowed_now');
      const outcome = await guarded(() => check.run(tx, task));
      await sql`release savepoint dispatch_event`.execute(tx);
      return outcome;
    } catch (error) {
      const reason = refusalOf(error);
      if (reason === undefined) throw error;
      await sql`rollback to savepoint dispatch_event`.execute(tx);
      await sql`release savepoint dispatch_event`.execute(tx);
      const refused = event.type === 'dispatch_review' && check?.cardId !== undefined ? auditedRefusals[reason] : undefined;
      if (refused) await this.audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'dispatch.reviewed',
        objectId: check?.cardId, metadata: { refused } });
      if (reason === 'local_only') await this.deps.orchestrator.localRefused(tx, session, task.id, 'other_person');
      return { outcome: 'denied', reason };
    }
  }

  private async one(tx: DbTransaction, session: DbSession, task: TaskRow, event: DispatchBridgeEvent): Promise<Prepared> {
    if (event.type === 'dispatch_request') return this.request(tx, session, task, event);
    if (event.type === 'dispatch_rollup_note') return this.note(tx, session, task, event);
    const { type, card_id, ...fields } = event;
    const cardId = parsed(DispatchCardId, card_id);
    const agent = party('agent', task.agent_id);
    // Not there, another company's, another asker's, above what the asker or the Agent may read, or no part of the
    // Agent's: all the same answer.
    const card = await loadCard(tx, session, cardId, false);
    const acts = card?.origin_user_id === task.origin_user_id && [partyKey(party(card.dispatcher_kind, card.dispatcher_id)),
      ...card.handler_ids].includes(partyKey(agent));
    if (!acts) throw new Refused('not_found');
    const level = cardLevel(card);
    if (!await mayReadLevel(this.deps.sync, tx, session, level) || !await this.cards.targetHolds(tx, session, level, agent)) {
      throw new Refused('not_found');
    }
    const owner = await this.agentRow(tx, session, task.agent_id);
    if (!owner) throw new Refused('not_found');
    const executing = type === 'dispatch_accept' || type === 'dispatch_return' || type === 'dispatch_transfer' || type === 'dispatch_submit';
    if (executing && owner.owner_id !== session.userId) throw new Refused('not_allowed');
    const words = (text: string, max: number) => this.words(tx, session, text, max);
    /** `text`: the step puts the Agent's words on the card. Who reads the card next is the step's own question. */
    const prepared = (text: boolean, input: { expected_version: number },
      step: (tx: DbTransaction, card: CardRow, actor: CardActor) => Promise<void>): Prepared => ({
      cardId,
      run: async (tx, task) => {
        const locked = await loadCard(tx, session, cardId, true);
        if (!locked) throw new Refused('not_found');
        // Another level than the questions above were asked for: the Bridge sends the batch again.
        if (cardLevel(locked) !== level) throw new ApiError('UNAVAILABLE');
        if (locked.version !== input.expected_version) throw new Refused('card_changed');
        if (text) await this.mayWrite(tx, task, locked, level);
        await step(tx, locked, { party: agent, ownerId: owner.owner_id, local: task.local_touched, limited: task.limited_touched,
          localNotes: task.local_notes_read });
        const now = await loadCard(tx, session, cardId, false);
        return { outcome: 'allowed', card_id: cardId, ...(now && { version: now.version }) };
      },
    });
    if (type === 'dispatch_accept') {
      const input = parsed(dispatchVersioned, fields);
      return prepared(false, input, (tx, card, actor) => this.cards.accept(tx, session, card, actor));
    }
    if (type === 'dispatch_return') {
      const input = parsed(dispatchReturn, fields);
      const reason = await words(input.reason, 1000);
      return prepared(true, input, (tx, card, actor) => this.cards.giveBack(tx, session, card, actor, { ...input, reason }));
    }
    if (type === 'dispatch_transfer') {
      const input = parsed(transferRequestCreate, fields);
      const reason = await words(input.reason, 2000);
      const answers = { holds: await this.cards.targetMayHold(tx, session, card, input.to), rules: await this.cards.rulesHold(tx, session, card, input.to) };
      return prepared(true, input, (tx, card, actor) => this.cards.askTransfer(tx, session, card, actor, { to: input.to, reason }, answers));
    }
    if (type === 'dispatch_submit') {
      const input = parsed(dispatchSubmit, fields);
      const summary = await words(input.summary, 4000);
      return prepared(true, input, (tx, card, actor) => this.cards.submit(tx, session, card, actor, summary));
    }
    if (type === 'dispatch_redispatch') {
      const input = parsed(dispatchRedispatch, fields);
      const holds = await this.cards.targetMayHold(tx, session, card, input.to);
      return prepared(false, input, (tx, card, actor) => this.cards.redispatch(tx, session, card, actor, input.to, holds));
    }
    const { decision, note, expected_version } = event;
    if (decision === 'ask_origin') {
      const input = parsed(dispatchVersioned, { expected_version });
      return prepared(false, input, (tx, card, actor) => this.cards.askOrigin(tx, session, card, actor));
    }
    if (decision === 'redo' && !note?.trim()) throw new Refused('reason_required');
    const input = parsed(dispatchReview, { expected_version, accept: decision === 'accept', ...(decision === 'redo' && { note }) });
    const why = input.note === undefined ? undefined : await words(input.note, 1000);
    return prepared(why !== undefined, input, (tx, card, actor) =>
      this.cards.review(tx, session, card, actor, { accept: input.accept, note: why }));
  }

  /** A new work item and its card, together or not at all. */
  private async request(tx: DbTransaction, session: DbSession, task: TaskRow,
    event: Extract<DispatchBridgeEvent, { type: 'dispatch_request' }>): Promise<Prepared> {
    const input = parsed(dispatchRequest, fieldsOf(event));
    const self = party('agent', task.agent_id);
    if (partyKey(input.to) === partyKey(self)) throw new Refused('not_allowed');
    // What the Agent writes may hold anything the task has read: never below that level, whatever the event says.
    const level = maxData(levelOf(task), input.data_level ?? 'public');
    if (!await mayReadLevel(this.deps.sync, tx, session, level) || !await this.cards.targetHolds(tx, session, level, self)) {
      throw new Refused('not_allowed');
    }
    if (!await this.cards.targetHolds(tx, session, level, input.to)) throw new Refused('target_cannot_read');
    const agent = input.to.kind === 'agent' ? await this.agentRow(tx, session, input.to.id) : undefined;
    const executor = input.to.kind === 'user' ? input.to.id : agent?.owner_id;
    if (executor === undefined) throw new Refused('target_cannot_read');
    const parent = task.handoff.context.work_item_id ?? null;
    const parentLevel = parent === null ? undefined : await this.parentLevel(tx, session, task, parent);
    const title = await this.words(tx, session, input.title, 200);
    const reason = await this.words(tx, session, input.reason, 2000);
    const output = await this.words(tx, session, input.expected_output, 2000);
    return {
      cap: true,
      run: async (tx, task) => {
        // Also what the run learned by looking colleagues up: a card, and the work item it opens, has other readers.
        if (localCardLimit(task) || task.people_touched) throw new Refused('local_only');
        const limited = task.limited_touched ?? false;
        // Also for a card that waits for its confirmation: these are its readers after it. Limited words and words of a run
        // that used local files (local_notes_read) both go only to the asker or their own Agents.
        if (limited || task.local_notes_read) await this.onlyAskers(tx, task, [partyKey(self), partyKey(input.to)]);
        if (parent !== null && (await this.parentRow(tx, session, parent))?.data_level !== parentLevel) throw new ApiError('UNAVAILABLE');
        const hit = (await sql<{ hit: string | null }>`select br_dispatch_cap_hit(${session.tenantId}, ${session.userId},
          ${input.to.kind}, ${input.to.id}) as hit`.execute(tx)).rows[0].hit;
        if (hit !== null && await this.unconfirmed(tx, session) >= maxDispatchUnconfirmed) throw new Refused('too_many_waiting');
        // A work item is listed to more people than its card. For limited words and words of a run that used local files
        // (local_notes_read) it therefore has a fixed title, and the Agent's own one is on the card, read only by the asker's own.
        const fixedTitle = limited || (task.local_notes_read ?? false);
        const workItem = 'wi_' + randomUUID();
        await tx.insertInto('work_items').values({
          id: workItem, tenant_id: session.tenantId, created_by: session.userId, status: 'open',
          title: fixedTitle ? limitedTitle : title, description: '',
          owner_id: hit === null ? executor : session.userId, data_level: level,
        }).execute();
        await tx.insertInto('events').values({
          id: 'evt_' + randomUUID(), tenant_id: session.tenantId, object_type: 'work_item', object_id: workItem,
          actor_id: session.userId, type: 'created', payload: { dispatched_by: task.agent_id },
        }).execute();
        await this.audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'work_item.created', objectId: workItem });
        const cardId = 'dsp_' + randomUUID();
        await sql`insert into dispatch_cards (id, tenant_id, work_item_id, dispatcher_kind, dispatcher_id, assignee_kind, assignee_id,
            origin_user_id, parent_task_id, parent_work_item_id, data_level, reason, expected_output, status, handler_ids, auto, due_at)
          values (${cardId}, ${session.tenantId}, ${workItem}, 'agent', ${task.agent_id}, ${input.to.kind}, ${input.to.id},
            ${session.userId}, ${task.id}, ${parent}, ${level},
            ${fixedTitle ? cutText(title + '\n' + reason, 2000) : reason}, ${output}, ${hit === null ? 'pending' : 'needs_confirm'},
            ${sql`array[${partyKey(input.to)}]`}, true, ${input.due_at ?? null})`.execute(tx);
        const card = await loadCard(tx, session, cardId, false);
        if (!card) throw new Refused('not_allowed');
        await this.cards.event(tx, session, card, hit === null ? 'created' : 'needs_confirm', { actor: self,
          words: { limited, localNotes: task.local_notes_read } });
        return { outcome: hit === null ? 'created' : 'needs_confirm', card_id: cardId, version: card.version };
      },
    };
  }

  /** How many cards wait for this asker's confirmation. Read under the cap lock: two batches cannot both add the last. */
  private async unconfirmed(tx: DbTransaction, session: DbSession) {
    return (await sql<{ waiting: number }>`select count(*)::int as waiting from dispatch_cards where tenant_id = ${session.tenantId}
      and origin_user_id = ${session.userId} and status = 'needs_confirm'`.execute(tx)).rows[0].waiting;
  }

  /** The note on a parent work item, by an Agent that dispatched work under it for this asker. */
  private async note(tx: DbTransaction, session: DbSession, task: TaskRow,
    event: Extract<DispatchBridgeEvent, { type: 'dispatch_rollup_note' }>): Promise<Prepared> {
    const { parent_work_item_id, ...fields } = event;
    const parent = parsed(WorkItemId, parent_work_item_id);
    const input = parsed(rollupNoteUpdate, fieldsOf(fields));
    const dispatched = async (tx: DbTransaction) => (await sql<{ ok: boolean }>`select exists (select from dispatch_cards c
      where c.tenant_id = ${session.tenantId} and c.parent_work_item_id = ${parent} and c.dispatcher_kind = 'agent'
        and c.dispatcher_id = ${task.agent_id} and c.origin_user_id = ${task.origin_user_id}) as ok`.execute(tx)).rows[0].ok;
    if (!await dispatched(tx)) throw new Refused('not_found');
    const level = await this.parentLevel(tx, session, task, parent);
    const note = await this.words(tx, session, input.note ?? '', 4000);
    return {
      rollup: parent,
      run: async (tx, task) => {
        const item = await this.parentRow(tx, session, parent);
        if (item?.data_level !== level) throw new ApiError('UNAVAILABLE');
        if (above(levelOf(task), level)) throw new Refused('level_above_card');
        // Everyone who works on the parent reads the note, not only the asker.
        if (task.local_touched || task.limited_touched || task.people_touched || task.local_notes_read) throw new Refused('local_only');
        await this.cards.writeNote(tx, session, party('agent', task.agent_id), parent, { ...input, note }, () => dispatched(tx));
        const now = (await sql<{ version: number }>`select version from dispatch_rollups where tenant_id = ${session.tenantId}
          and parent_work_item_id = ${parent}`.execute(tx)).rows.at(0);
        return { outcome: 'allowed', ...(now && { version: now.version }) };
      },
    };
  }

  private async agentRow(tx: DbTransaction, session: DbSession, id: string) {
    return (await sql<{ kind: string; owner_id: string }>`select kind, owner_id from agents where tenant_id = ${session.tenantId}
      and id = ${id}`.execute(tx)).rows.at(0);
  }

  private async parentRow(tx: DbTransaction, session: DbSession, id: string) {
    return (await sql<{ data_level: DataLevel }>`select data_level from work_items where tenant_id = ${session.tenantId}
        and id = ${id}`.execute(tx)).rows.at(0);
  }

  /** A card hung under the parent, or its note, changes the parent: inner and core only, as a claim or a status change (changesWork). */
  private async parentLevel(tx: DbTransaction, session: DbSession, task: TaskRow, id: string) {
    const item = await this.parentRow(tx, session, id);
    if (!await changesWork(tx)) throw new Refused('parent_not_allowed');
    if (!item || !await mayReadLevel(this.deps.sync, tx, session, item.data_level)
      || !await this.cards.targetHolds(tx, session, item.data_level, party('agent', task.agent_id))) {
      throw new Refused('parent_not_allowed');
    }
    return item.data_level;
  }

  /** The Agent's words as others may see them: an Agent the asker may not see is not named. Never empty. */
  private async words(tx: DbTransaction, session: DbSession, text: string, max: number) {
    return cutText(await this.deps.orchestrator.redactAgentMentions(tx, session, text), max);
  }

  /**
   * May this run's words go on this card: not from above its level, and from a run that used local files, read documents
   * not open to the whole company, or was given words of a run that used local files (local_notes_read) only among the
   * asker's own. The event keeps the mark of the last, so that a run given these words afterwards has it too.
   */
  private async mayWrite(tx: DbTransaction, task: TaskRow, card: CardRow, level: DataLevel) {
    if (above(levelOf(task), level)) throw new Refused('level_above_card');
    // Not even among the asker's own Agents.
    if (task.people_touched) throw new Refused('local_only');
    if (!touchedLocal(task) && !task.limited_touched) return;
    await this.onlyAskers(tx, task, [partyKey(party(card.dispatcher_kind, card.dispatcher_id)), ...card.handler_ids]);
  }

  /** Are all these readers the task's asker, or Agents of theirs alone? */
  private async onlyAskers(tx: DbTransaction, task: TaskRow, readers: string[]) {
    for (const reader of readers) {
      if (!await askersOwn(tx, task.tenant_id, task.origin_user_id, reader)) throw new Refused('local_only');
    }
  }

  async updates(tx: DbTransaction, session: DbSession, bridgeId: string): Promise<Updates> {
    const rows = (await sql<{
      event_id: string; type: DispatchEventType; return_code: Updates[number]['return_code']; note: string | null; task_id: string;
      task: Pick<TaskRow, 'data_level' | 'kb_level' | 'drive_touched'>; card_id: string; status: CardRow['status']; version: number;
      title: string; assignee_kind: 'user' | 'agent'; assignee_id: string; redo_count: number; data_level: DataLevel; item_level: DataLevel;
      from_local: boolean; from_limited: boolean; from_local_notes: boolean;
    }>`select e.id as event_id, e.type, e.return_code, e.note, e.from_local, e.from_limited, e.from_local_notes, t.id as task_id,
        jsonb_build_object('data_level', t.data_level) as task,
        c.id as card_id, c.status, c.version, w.title, c.assignee_kind, c.assignee_id, c.redo_count, c.data_level,
        w.data_level as item_level
      from agent_tasks t
        join dispatch_cards c on c.tenant_id = t.tenant_id and c.parent_task_id = t.id and c.dispatcher_kind = 'agent'
          and c.dispatcher_id = t.agent_id and c.origin_user_id = t.origin_user_id
        join work_items w on w.tenant_id = c.tenant_id and w.id = c.work_item_id
        join dispatch_card_events e on e.tenant_id = c.tenant_id and e.card_id = c.id
      where t.tenant_id = ${session.tenantId} and t.claimed_by_bridge = ${bridgeId} and t.status = 'running'
        and t.origin_user_id = ${session.userId}
        and (e.type in ('transfer_approved', 'transfer_rejected') or (e.type = 'returned' and c.status = 'returned')
          or (e.type = 'submitted' and c.status = 'submitted' and c.reviewer_kind = 'agent' and c.reviewer_id = t.agent_id))
        and not exists (select from task_events told where told.tenant_id = t.tenant_id and told.task_id = t.id
          and told.type = 'dispatch_update' and told.payload->>'event_id' = e.id)
      order by e.occurred_at, e.id`.execute(tx)).rows;
    const readable = new Map<DataLevel, boolean>();
    const out: Updates = [];
    for (const row of rows) {
      const level = maxData(row.item_level, row.data_level);
      if (above(level, row.task.data_level)) continue;
      try {
        if (!readable.has(level)) readable.set(level, await mayReadLevel(this.deps.sync, tx, session, level));
      } catch (error) {
        if (error instanceof AuthzUnavailable) return out;
        throw error;
      }
      if (!readable.get(level)) continue;
      await sql`insert into task_events (tenant_id, task_id, type, payload) values (${session.tenantId}, ${row.task_id},
        'dispatch_update', ${JSON.stringify({ event_id: row.event_id, card_id: row.card_id, bridge_id: bridgeId })})`.execute(tx);
      if (row.from_local) await sql`update agent_tasks set local_touched = true where tenant_id = ${session.tenantId}
        and id = ${row.task_id} and not local_touched`.execute(tx);
      if (row.from_limited) await sql`update agent_tasks set limited_touched = true where tenant_id = ${session.tenantId}
        and id = ${row.task_id} and not limited_touched`.execute(tx);
      if (row.from_local_notes) await sql`update agent_tasks set local_notes_read = true where tenant_id = ${session.tenantId}
        and id = ${row.task_id} and not local_notes_read`.execute(tx);
      out.push({
        task_id: row.task_id, card_id: row.card_id, kind: row.type === 'submitted' ? 'review_needed' : row.type as 'returned',
        status: row.status, version: row.version, title: row.title, assignee: party(row.assignee_kind, row.assignee_id),
        return_code: row.return_code, note: row.note, redo_count: row.redo_count,
      });
    }
    return out;
  }
}
