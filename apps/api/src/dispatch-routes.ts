import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import type { Context } from 'hono';
import { sql } from 'kysely';
import {
  dispatchCancel, dispatchCardDetail, dispatchCardRecord, dispatchListQuery, dispatchOverdueStatuses, dispatchReclaim,
  dispatchRedispatch, dispatchReturn, dispatchResult, dispatchReview, dispatchRollup, dispatchSubmit, dispatchVersioned, rollupNoteUpdate,
  transferDecide, transferRequestCreate,
} from '@brain-ripple/contracts/dispatch';
import type {
  AcceptedByKind, DispatchCardDetail, DispatchCardRecord, DispatchEventType, DispatchParty, DispatchStatus, ReturnCode,
} from '@brain-ripple/contracts/dispatch';
import { DispatchCardId, DispatchTransferId, WorkItemId } from '@brain-ripple/contracts';
import { keyRefusalMessages } from '@brain-ripple/contracts/chat';
import { dataLevelRank } from '@brain-ripple/contracts/policy';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import type { AgentAccess } from './agents.ts';
import type { Audit } from './audit-port.ts';
import type { AuthzSync } from './authz-sync.ts';
import type { DbSession, DbTransaction, openDb } from './db.ts';
import { asUser, withSession } from './db.ts';
import { notifyDispatchEvent } from './dispatch-notify.ts';
import type { DispatchTasks } from './dispatch-tasks.ts';
import { ApiError, readBody } from './http.ts';
import { askersOwn } from './local-scope.ts';
import type { Orchestrator } from './orchestration.ts';
import type { RateLimiter } from './rate-limit.ts';
import { agentTakeRefusal, changesWork, mayReadLevel, readableLevels } from './work-claims.ts';

type Db = ReturnType<typeof openDb>;

export interface CardRow {
  id: string; tenant_id: string; work_item_id: string; title: string; dispatcher_kind: 'user' | 'agent'; dispatcher_id: string;
  assignee_kind: 'user' | 'agent'; assignee_id: string; origin_user_id: string; parent_task_id: string | null;
  parent_work_item_id: string | null; data_level: DataLevel; reason: string; expected_output: string; status: DispatchStatus;
  status_before_request: 'pending' | 'in_progress' | null; transfer_count: number; handler_ids: string[]; returned_by: string[];
  auto: boolean; due_at: Date | null; submitted_at: Date | null; auto_accept_at: Date | null; version: number; created_at: Date;
  updated_at: Date; item_level: DataLevel; reclaimable: boolean;
  reviewer_kind: 'user' | 'agent' | null; reviewer_id: string | null; redo_count: number;
  accepted_by_kind: AcceptedByKind | null; accepted_at: Date | null;
  /** Never sent on by its asker: waiting for their confirmation, or stopped while it waited. See unsentCard. */
  unsent: boolean;
  /** Results on the card from runs that used local files or local notes; null for anyone but the asker. */
  local_count: number | null;
}

interface TransferRow {
  id: string; card_id: string; from_kind: 'user' | 'agent'; from_id: string; to_kind: 'user' | 'agent'; to_id: string;
  reason: string; status: 'pending' | 'approved' | 'rejected' | 'withdrawn'; decided_by_kind: 'agent_rule' | 'user' | null;
  decided_at: Date | null; created_at: Date;
}

const iso = (value: Date) => value.toISOString();
const isoOrNull = (value: Date | null) => value === null ? null : value.toISOString();
export const partyKey = (party: DispatchParty) => party.kind + ':' + party.id;
export const party = (kind: 'user' | 'agent', id: string) => ({ kind, id });

/**
 * The audit action of each card event (spec §2 稽核; packages/audit auditActions checks the name): an approval and a
 * rejection are both transfer_decided.
 */
const auditAction = {
  created: 'dispatch.created', needs_confirm: 'dispatch.cap_blocked', cap_blocked: 'dispatch.cap_blocked',
  confirmed: 'dispatch.confirmed', accepted: 'dispatch.accepted', returned: 'dispatch.returned',
  redispatched: 'dispatch.redispatched', transfer_requested: 'dispatch.transfer_requested',
  transfer_approved: 'dispatch.transfer_decided', transfer_rejected: 'dispatch.transfer_decided',
  transfer_withdrawn: 'dispatch.transfer_withdrawn', submitted: 'dispatch.submitted', stopped: 'dispatch.stopped',
  reviewed: 'dispatch.reviewed', redo: 'dispatch.reviewed', review_asked_origin: 'dispatch.review_asked_origin',
  auto_accepted: 'dispatch.auto_accepted', self_completed: 'dispatch.self_completed',
} as const satisfies Record<DispatchEventType, `dispatch.${string}`>;

/**
 * A card its asker never sent on: it waits for their confirmation, or it was stopped while it waited (still automatic,
 * as only a confirmation clears auto, and held at a cap from the start, which its 'needs_confirm' event says). It is the
 * asker's alone, as migration 202 keeps it in the database too.
 */
const unsentCard = sql`case when c.status = 'needs_confirm' then true
  when c.status = 'stopped' and c.auto then exists (select from dispatch_card_events e
    where e.tenant_id = c.tenant_id and e.card_id = c.id and e.type = 'needs_confirm')
  else false end`;

const cardColumns = sql`c.id, c.tenant_id, c.work_item_id, w.title, c.dispatcher_kind, c.dispatcher_id, c.assignee_kind,
  c.assignee_id, c.origin_user_id, c.parent_task_id, c.parent_work_item_id, c.data_level, c.reason, c.expected_output, c.status,
  c.status_before_request, c.transfer_count, c.handler_ids, c.returned_by, c.auto, c.due_at, c.submitted_at, c.auto_accept_at,
  ${unsentCard} as unsent,
  c.version, c.created_at, c.updated_at, w.data_level as item_level, c.reviewer_kind, c.reviewer_id, c.redo_count,
  c.accepted_by_kind, c.accepted_at,
  coalesce(case when c.origin_user_id = br_user() then br_dispatch_reclaimable(c.tenant_id, c.id) end, false) as reclaimable,
  case when c.origin_user_id = br_user() then (select count(*)::int from dispatch_card_events e
    where e.tenant_id = c.tenant_id and e.card_id = c.id and (e.from_local or e.from_local_notes)) end as local_count`;

function transferRecord(row: TransferRow) {
  return {
    id: row.id, from: party(row.from_kind, row.from_id), to: party(row.to_kind, row.to_id), reason: row.reason, status: row.status,
    decided_by_kind: row.decided_by_kind, decided_at: isoOrNull(row.decided_at), created_at: iso(row.created_at),
  };
}

function cardRecord(row: CardRow, pending: TransferRow | undefined, now: Date): DispatchCardRecord {
  return {
    id: row.id, work_item_id: row.work_item_id, title: row.title, dispatcher: party(row.dispatcher_kind, row.dispatcher_id),
    assignee: party(row.assignee_kind, row.assignee_id), origin_user_id: row.origin_user_id, data_level: row.data_level,
    reason: row.reason, expected_output: row.expected_output, status: row.status, transfer_count: row.transfer_count,
    auto: row.auto, due_at: isoOrNull(row.due_at), submitted_at: isoOrNull(row.submitted_at),
    auto_accept_at: isoOrNull(row.auto_accept_at),
    reviewer: row.reviewer_kind !== null && row.reviewer_id !== null ? party(row.reviewer_kind, row.reviewer_id) : null,
    redo_count: row.redo_count, accepted_by_kind: row.accepted_by_kind, accepted_at: isoOrNull(row.accepted_at),
    overdue: row.due_at !== null && row.due_at < now && dispatchOverdueStatuses.includes(row.status),
    pending_transfer: pending ? transferRecord(pending) : null, reclaimable: row.reclaimable, version: row.version, created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
    // The asker's alone: the dispatcher and the handlers do not learn whether the asker's own files went into the card.
    ...(row.local_count !== null && { has_local_content: row.local_count > 0, local_content_count: row.local_count }),
  };
}

async function pendingTransfers(tx: DbTransaction, tenantId: string, cardIds: string[]) {
  if (cardIds.length === 0) return new Map<string, TransferRow>();
  const rows = (await sql<TransferRow>`select * from dispatch_transfer_requests
    where tenant_id = ${tenantId} and card_id = any(${cardIds}::text[]) and status = 'pending'`.execute(tx)).rows;
  return new Map(rows.map((row) => [row.card_id, row]));
}

export const cardLevel = (row: CardRow) => dataLevelRank[row.item_level] > dataLevelRank[row.data_level] ? row.item_level : row.data_level;

/** The card as row security shows it. The caller asks the permission service too: readCard, or the Bridge before its locks. */
export async function loadCard(tx: DbTransaction, session: DbSession, id: string, lock: boolean) {
  return (await sql<CardRow>`select ${cardColumns} from dispatch_cards c
      join work_items w on w.tenant_id = c.tenant_id and w.id = c.work_item_id
    where c.tenant_id = ${session.tenantId} and c.id = ${id} ${lock ? sql`for update of c` : sql``}`.execute(tx)).rows.at(0);
}

/**
 * Has a run that used local files, or read documents not open to the whole company, written on this card? `localNotes`: one
 * that was given words of a run that used local files.
 */
export async function cardWords(tx: DbTransaction, session: DbSession, cardId: string) {
  return (await sql<{ local: boolean; limited: boolean; localNotes: boolean }>`select coalesce(bool_or(e.from_local), false) as local,
      coalesce(bool_or(e.from_limited), false) as limited,
      coalesce(bool_or(e.from_local_notes), false) as "localNotes" from dispatch_card_events e
    where e.tenant_id = ${session.tenantId} and e.card_id = ${cardId}`.execute(tx)).rows[0];
}

async function readCard(tx: DbTransaction, session: DbSession, sync: AuthzSync, id: string, lock: boolean) {
  const row = await loadCard(tx, session, id, lock);
  if (!row || !await mayReadLevel(sync, tx, session, cardLevel(row))) throw new ApiError('NOT_FOUND');
  return row;
}

/**
 * The ids whose detail page the person can open: as row security and their levels allow, and a card not sent on is its
 * asker's alone.
 */
export async function openableCardIds(tx: DbTransaction, session: DbSession, levels: readonly DataLevel[], ids: readonly string[]) {
  const rows = (await sql<CardRow>`select ${cardColumns} from dispatch_cards c
      join work_items w on w.tenant_id = c.tenant_id and w.id = c.work_item_id
    where c.tenant_id = ${session.tenantId} and c.id = any(${ids}::text[])`.execute(tx)).rows;
  return new Set(rows.filter((row) => levels.includes(cardLevel(row)) && !(row.unsent && row.origin_user_id !== session.userId))
    .map((row) => row.id));
}

function cardId(value: string | undefined) {
  const parsed = DispatchCardId.safeParse(value);
  if (!parsed.success) throw new ApiError('NOT_FOUND');
  return parsed.data;
}

async function parse<T>(request: Request, schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }) {
  const result = schema.safeParse(await readBody(request));
  if (!result.success) throw new ApiError('BAD_REQUEST');
  return result.data;
}

export async function guarded<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof Object && 'code' in error) {
      if (error.code === '42501') throw new ApiError('FORBIDDEN');
      if (error.code === '23503') throw new ApiError('TARGET_CANNOT_READ');
      if (error.code === '23505') throw new ApiError('TRANSFER_PENDING');
      if (error.code === '23514') throw new ApiError('NOT_ALLOWED_NOW');
    }
    throw error;
  }
}

export interface DispatchDeps { sync: AuthzSync; access: AgentAccess; orchestrator: Orchestrator }

/** `local`: its words come from a run that used local files (K-2); `limited`: from one that read limited documents;
 *  `localNotes`: from one that was given words of a run that used local files. */
export interface CardActor { party: DispatchParty; ownerId: string; local?: boolean; limited?: boolean; localNotes?: boolean;
  /** A person's own words on the card: a step asks once it is theirs to take, ahead of its first write. An Agent's come masked. */
  refuseKeys?: () => void }
const personActor = (session: DbSession, refuseKeys?: () => void): CardActor =>
  ({ party: party('user', session.userId), ownerId: session.userId, ...(refuseKeys && { refuseKeys }) });

/** Each step of a card, for the person's routes and the Bridge alike: who may, when, what is written, event and audit. */
export function dispatchCards(audit: Audit, { sync, access, orchestrator }: DispatchDeps) {
  const event = async (tx: DbTransaction, session: DbSession, card: CardRow, type: DispatchEventType,
    extra: { actor?: DispatchParty; returnCode?: ReturnCode; note?: string | null; words?: Pick<CardActor, 'local' | 'limited' | 'localNotes'>;
      byRule?: true;
      accepted?: boolean;
      reclaimed?: { transferWithdrawn: boolean }; notify?: false } = {}) => {
    const actor = extra.actor ?? party('user', session.userId);
    const eventId = 'dce_' + randomUUID();
    await sql`insert into dispatch_card_events (id, tenant_id, card_id, type, actor_kind, actor_id, return_code, note, from_local,
        from_limited, from_local_notes)
      values (${eventId}, ${session.tenantId}, ${card.id}, ${type}, ${actor.kind}, ${actor.id},
        ${extra.returnCode ?? null}, ${extra.note ?? null}, ${extra.words?.local ?? false}, ${extra.words?.limited ?? false},
        ${extra.words?.localNotes ?? false})`.execute(tx);
    if (extra.notify !== false) {
      await notifyDispatchEvent(tx, session, orchestrator, card.id, { eventId, type, actor, before: card });
    }
    const decided = type === 'transfer_approved' || type === 'transfer_rejected';
    await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: auditAction[type], objectId: card.id,
      metadata: { status: card.status, ...(extra.returnCode && { return_code: extra.returnCode }),
        ...(decided && { approved: type === 'transfer_approved' }), ...(extra.byRule && { by_rule: true }),
        ...(extra.accepted !== undefined && { accepted: extra.accepted }),
        ...(actor.kind === 'agent' && !extra.byRule && { agent_id: actor.id }),
        ...(extra.reclaimed && { reclaimed: true, transfer_withdrawn: extra.reclaimed.transferWithdrawn }) } });
  };

  const targetHolds = async (tx: DbTransaction, origin: DbSession, level: DataLevel, target: DispatchParty) => {
    if (target.kind === 'user') return mayReadLevel(sync, tx, { tenantId: origin.tenantId, userId: target.id }, level);
    return await agentTakeRefusal(access, orchestrator, tx, origin, target.id, level) === null;
  };
  const targetMayHold = async (tx: DbTransaction, session: DbSession, card: CardRow, target: DispatchParty) => {
    const item = (await sql<{ data_level: DataLevel }>`select data_level from work_items
      where tenant_id = ${session.tenantId} and id = ${card.work_item_id}`.execute(tx)).rows.at(0);
    if (item === undefined) return false;
    const level = cardLevel({ ...card, item_level: item.data_level });
    return targetHolds(tx, { tenantId: session.tenantId, userId: card.origin_user_id }, level, target);
  };

  /**
   * Words from a local run, one that read limited documents, or one given words of a local run (`localNotes`) stay with the
   * asker and their own Agents: `to` reads next.
   */
  const passOn = async (tx: DbTransaction, session: DbSession, card: CardRow, to: DispatchParty, actor?: CardActor) => {
    const words = await cardWords(tx, session, card.id);
    if (!actor?.local && !actor?.limited && !actor?.localNotes && !words.local && !words.limited && !words.localNotes) return;
    if (!await askersOwn(tx, session.tenantId, card.origin_user_id, partyKey(to))) throw new ApiError('CARD_WORDS_LIMITED');
  };

  const rulesHold = async (tx: DbTransaction, session: DbSession, card: CardRow, target: DispatchParty) => {
    if (card.dispatcher_kind !== 'agent' || target.kind !== 'agent') return false;
    const sameUnit = (await sql<{ ok: boolean }>`select br_shares_unit(${card.dispatcher_id}, 'agent', ${target.id}, 'agent') as ok`
      .execute(tx)).rows.at(0)?.ok === true;
    return sameUnit && await targetMayHold(tx, session, card, target);
  };

  const requireExecutor = (card: CardRow, actor: CardActor) => {
    if (card.assignee_kind !== actor.party.kind || card.assignee_id !== actor.party.id) throw new ApiError('FORBIDDEN');
  };
  const requireStatus = (card: CardRow, ...allowed: DispatchStatus[]) => {
    if (!allowed.includes(card.status)) throw new ApiError('NOT_ALLOWED_NOW');
  };
  const setStatus = async (tx: DbTransaction, card: CardRow, status: DispatchStatus) => {
    const moved = await sql`update dispatch_cards set status = ${status} where tenant_id = ${card.tenant_id} and id = ${card.id}`.execute(tx);
    // Row security hides the card from who writes it, e.g. an Agent's owner moved below its level: nothing moved.
    if (moved.numAffectedRows !== 1n) throw new ApiError('FORBIDDEN');
  };
  /** Runs `work` as the person the database lets move this actor's card: the session's own, or the Agent's owner. */
  const asActor = <T>(tx: DbTransaction, session: DbSession, actor: CardActor, work: () => Promise<T>) =>
    actor.ownerId === session.userId ? work() : asUser(tx, actor.ownerId, work);
  /** The card's status as the database left it (migration 104 may finish a card to oneself on submit). */
  const statusNow = async (tx: DbTransaction, card: CardRow) => (await sql<{ status: DispatchStatus }>`select status
    from dispatch_cards where tenant_id = ${card.tenant_id} and id = ${card.id}`.execute(tx)).rows.at(0)?.status;
  const archive = async (tx: DbTransaction, session: DbSession, card: CardRow) => {
    await sql`select br_dispatch_archive(${card.id})`.execute(tx);
    await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'dispatch.archived', objectId: card.id,
      metadata: { status: 'done' } });
  };

  /**
   * Approve a pending request: the request and the card move together (migration 091 checks both in this transaction).
   * False when the request is not there for `session` to approve (row security hid it): nothing moved.
   */
  const approve = async (tx: DbTransaction, session: DbSession, card: CardRow, request: TransferRow, by: 'user' | 'agent_rule') => {
    await passOn(tx, session, card, party(request.to_kind, request.to_id));
    const decided = await sql`update dispatch_transfer_requests set status = 'approved', decided_by_kind = ${by}
      where tenant_id = ${card.tenant_id} and id = ${request.id} and status = 'pending'`.execute(tx);
    if (decided.numAffectedRows !== 1n) return false;
    const moved = await sql`update dispatch_cards set status = 'pending', assignee_kind = ${request.to_kind},
        assignee_id = ${request.to_id}, transfer_count = ${card.transfer_count + 1}
      where tenant_id = ${card.tenant_id} and id = ${card.id}`.execute(tx);
    if (moved.numAffectedRows !== 1n) throw new ApiError('CARD_CHANGED');
    await event(tx, session, card, 'transfer_approved',
      by === 'agent_rule' ? { actor: party(card.dispatcher_kind, card.dispatcher_id), byRule: true } : {});
    return true;
  };

  const rulesApprove = async (tx: DbTransaction, session: DbSession, card: CardRow, request: TransferRow, requester: string,
    holds?: boolean) => {
    if (card.dispatcher_kind !== 'agent' || card.origin_user_id === requester) return false;
    const asker = { tenantId: session.tenantId, userId: card.origin_user_id };
    return asUser(tx, asker.userId, async () => {
      // The asker sees the card (their level, RLS) and the request: else the approval would be refused (it stays pending).
      const visible = (await sql`select 1 from dispatch_transfer_requests r join dispatch_cards c
          on c.tenant_id = r.tenant_id and c.id = r.card_id
        where r.tenant_id = ${card.tenant_id} and r.id = ${request.id} and r.status = 'pending'`.execute(tx)).rows.length === 1;
      return visible && (holds ?? await rulesHold(tx, asker, card, party(request.to_kind, request.to_id)));
    });
  };
  const approveByRules = async (tx: DbTransaction, session: DbSession, card: CardRow, request: TransferRow) => {
    const asker = { tenantId: session.tenantId, userId: card.origin_user_id };
    await asUser(tx, asker.userId, () => approve(tx, asker, card, request, 'agent_rule'));
  };

  const accept = async (tx: DbTransaction, session: DbSession, card: CardRow, actor: CardActor) => {
    requireExecutor(card, actor);
    requireStatus(card, 'pending');
    await passOn(tx, session, card, actor.party);
    await asActor(tx, session, actor, () => setStatus(tx, card, 'in_progress'));
    await event(tx, session, card, 'accepted', { actor: actor.party });
  };

  const giveBack = async (tx: DbTransaction, session: DbSession, card: CardRow, actor: CardActor,
    input: { return_code: ReturnCode; reason: string }) => {
    requireExecutor(card, actor);
    requireStatus(card, 'pending', 'in_progress');
    actor.refuseKeys?.();
    await asActor(tx, session, actor, () => setStatus(tx, card, 'returned'));
    await event(tx, session, card, 'returned', { actor: actor.party, returnCode: input.return_code, note: input.reason, words: actor });
  };

  const askTransfer = async (tx: DbTransaction, session: DbSession, card: CardRow, actor: CardActor,
    input: { to: DispatchParty; reason: string }, answers: { holds?: boolean; rules?: boolean } = {}) => {
    requireExecutor(card, actor);
    if (card.status === 'transfer_pending') throw new ApiError('TRANSFER_PENDING');
    requireStatus(card, 'pending', 'in_progress');
    actor.refuseKeys?.();
    if (card.transfer_count >= 3) throw new ApiError('TRANSFER_CAP');
    if (card.handler_ids.includes(partyKey(input.to))) throw new ApiError('HANDLED_BEFORE');
    if (!(answers.holds ?? await targetMayHold(tx, session, card, input.to))) throw new ApiError('TARGET_CANNOT_READ');
    await passOn(tx, session, card, input.to, actor);
    const request = await asActor(tx, session, actor, async () => {
      await setStatus(tx, card, 'transfer_pending');
      return (await sql<TransferRow>`insert into dispatch_transfer_requests (id, tenant_id, card_id,
          from_kind, from_id, to_kind, to_id, reason)
        values (${'dtr_' + randomUUID()}, ${session.tenantId}, ${card.id}, ${actor.party.kind}, ${actor.party.id}, ${input.to.kind},
          ${input.to.id}, ${input.reason}) returning *`.execute(tx)).rows[0];
    });
    const requested = { ...card, status: 'transfer_pending' as const };
    const byRules = await rulesApprove(tx, session, requested, request, actor.ownerId, answers.rules);
    await event(tx, session, card, 'transfer_requested', { actor: actor.party, note: input.reason, words: actor,
      ...(byRules && { notify: false as const }) });
    if (byRules) await approveByRules(tx, session, requested, request);
  };

  const submit = async (tx: DbTransaction, session: DbSession, card: CardRow, actor: CardActor, summary: string) => {
    requireExecutor(card, actor);
    requireStatus(card, 'in_progress');
    actor.refuseKeys?.();
    await asActor(tx, session, actor, () => setStatus(tx, card, 'submitted'));
    if (await statusNow(tx, card) === 'done') {
      await event(tx, session, card, 'self_completed', { actor: actor.party, note: summary, words: actor });
      await archive(tx, session, card);
    } else {
      await event(tx, session, card, 'submitted', { actor: actor.party, note: summary, words: actor });
    }
  };

  const redispatch = async (tx: DbTransaction, session: DbSession, card: CardRow, actor: CardActor, to: DispatchParty, holds?: boolean) => {
    if (card.dispatcher_kind !== actor.party.kind || card.dispatcher_id !== actor.party.id) throw new ApiError('FORBIDDEN');
    requireStatus(card, 'returned');
    if (card.returned_by.includes(partyKey(to))) throw new ApiError('RETURNED_BY_TARGET');
    if (card.handler_ids.includes(partyKey(to))) throw new ApiError('HANDLED_BEFORE');
    if (partyKey(to) === partyKey(actor.party)) throw new ApiError('NOT_ALLOWED_NOW');
    if (!(holds ?? await targetMayHold(tx, session, card, to))) throw new ApiError('TARGET_CANNOT_READ');
    await passOn(tx, session, card, to, actor);
    const moved = await sql`update dispatch_cards set status = 'pending', assignee_kind = ${to.kind}, assignee_id = ${to.id}
      where tenant_id = ${card.tenant_id} and id = ${card.id}`.execute(tx);
    if (moved.numAffectedRows !== 1n) throw new ApiError('FORBIDDEN');
    await event(tx, session, card, 'redispatched', { actor: actor.party });
  };

  const requireReviewer = (card: CardRow, actor: CardActor) => {
    if (card.status !== 'submitted') throw new ApiError('NOT_SUBMITTED');
    if (card.reviewer_kind !== actor.party.kind || card.reviewer_id !== actor.party.id) throw new ApiError('FORBIDDEN');
  };
  const review = async (tx: DbTransaction, session: DbSession, card: CardRow, actor: CardActor, input: { accept: boolean; note?: string | undefined }) => {
    requireReviewer(card, actor);
    actor.refuseKeys?.();
    if (input.accept) {
      await setStatus(tx, card, 'done');
      await event(tx, session, card, 'reviewed', { actor: actor.party, accepted: true });
      await archive(tx, session, card);
    } else {
      await event(tx, session, card, 'redo', { actor: actor.party, note: input.note ?? null, words: actor, accepted: false });
      await setStatus(tx, card, 'in_progress');
    }
  };

  const askOrigin = async (tx: DbTransaction, session: DbSession, card: CardRow, actor: CardActor) => {
    requireReviewer(card, actor);
    const moved = await sql`update dispatch_cards set reviewer_kind = 'user', reviewer_id = ${card.origin_user_id}
      where tenant_id = ${card.tenant_id} and id = ${card.id}`.execute(tx);
    if (moved.numAffectedRows !== 1n) throw new ApiError('FORBIDDEN');
    await event(tx, session, card, 'review_asked_origin', { actor: actor.party });
  };

  const writeNote = async (tx: DbTransaction, session: DbSession, writer: DispatchParty, parent: string,
    input: { expected_version: number; note: string | null }, may: () => Promise<boolean>) => {
    const row = (await sql<{ id: string; version: number }>`select id, version from dispatch_rollups
      where tenant_id = ${session.tenantId} and parent_work_item_id = ${parent} for update`.execute(tx)).rows.at(0);
    if (row === undefined) throw new ApiError('NOT_FOUND');
    if (row.version !== input.expected_version) throw new ApiError('CARD_CHANGED');
    const writes = await may();
    if (!writes) throw new ApiError('FORBIDDEN');
    // An Agent's note comes with its keys already masked (the task events route).
    if (writer.kind === 'user' && input.note !== null) orchestrator.refuseSecret(input.note, keyRefusalMessages.edited);
    // Who wrote it last, also when they cleared it. br_dispatch_rollup_guard (migration 215) checks it: a person only as themselves,
    // an Agent only when it dispatched a card under the parent and the caller is that card's asker or the Agent's owner.
    await sql`update dispatch_rollups set note = ${input.note}, note_by_kind = ${writer.kind}, note_by_id = ${writer.id}
      where tenant_id = ${session.tenantId} and id = ${row.id}`.execute(tx);
    await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'dispatch.rollup_noted',
      objectId: row.id, metadata: { status: 'noted', ...(input.note === null && { cleared: true as const }),
        ...(writer.kind === 'agent' && { agent_id: writer.id }) } });
  };

  return { event, targetHolds, targetMayHold, passOn, rulesHold, requireStatus, setStatus, archive, approve, accept, giveBack, askTransfer,
    submit, redispatch, review, askOrigin, writeNote };
}

export function dispatchRoutes(db: Db, audit: Audit, deps: DispatchDeps & { limiter: RateLimiter; tasks: DispatchTasks }) {
  const routes = new Hono<{ Variables: { session: DbSession } }>();
  const { sync, limiter } = deps;
  const cards = dispatchCards(audit, deps);
  const { event, targetMayHold, passOn, requireStatus, setStatus, approve } = cards;

  const respond = async (tx: DbTransaction, session: DbSession, id: string) => {
    const row = await readCard(tx, session, sync, id, false);
    const pending = await pendingTransfers(tx, session.tenantId, [row.id]);
    return cardRecord(row, pending.get(row.id), new Date());
  };

  /**
   * One write on one card: lock it, compare the version, run the change, answer the card as it is now. `counted`: the
   * route already took this request from the rate limit. `before`: a check of the locked card that answers ahead of the
   * version. `refuseKeys`: refuses the words of the body when they hold a key, with the sentence `keyRefused`. A step that
   * takes words calls it once it is the person's to take and before its first write, so that who may and when is answered
   * first. Once committed, the card's Agent gets its task or loses it, for the card's asker; a failure there leaves the
   * change standing and the sweep tries again.
   */
  const write = async <B extends { expected_version?: number; reason?: string; note?: string | undefined; summary?: string }>(
    c: Context<{ Variables: { session: DbSession } }>, body: B,
    change: (tx: DbTransaction, session: DbSession, card: CardRow, body: B, refuseKeys: () => void) => Promise<void>, counted = false,
    before?: (session: DbSession, card: CardRow) => void, keyRefused: string = keyRefusalMessages.sent,
  ) => {
    const session = c.get('session');
    if (!counted && !limiter.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
    const id = cardId(c.req.param('id'));
    const refuseKeys = () => {
      for (const text of [body.reason, body.note, body.summary]) {
        if (text !== undefined) deps.orchestrator.refuseSecret(text, keyRefused);
      }
    };
    const { record, asker } = await guarded(() => withSession(db, session, async (tx) => {
      const card = await readCard(tx, session, sync, id, true);
      before?.(session, card);
      if (body.expected_version !== undefined && body.expected_version !== card.version) throw new ApiError('CARD_CHANGED');
      await change(tx, session, card, body, refuseKeys);
      return { record: await respond(tx, session, id), asker: card.origin_user_id };
    }));
    await deps.tasks.settle({ tenantId: session.tenantId, userId: asker }, id);
    return record;
  };

  /**
   * A stop changes the card's version, so its asker, the only one who confirms, is told why ahead of the version: the
   * card is stopped for good. Anyone else gets the usual answers.
   */
  const stoppedBeforeConfirm = (session: DbSession, card: CardRow) => {
    if (card.origin_user_id === session.userId && card.status === 'stopped') {
      throw new ApiError('NOT_ALLOWED_NOW', '這張卡已停止，不能再確認。需要的話請重新派一張。');
    }
  };

  const isExecutor = (session: DbSession, card: CardRow) => card.assignee_kind === 'user' && card.assignee_id === session.userId;
  /**
   * A card the asker gave themselves, as migration 104 decides it (to_self) from the card as it is now: the executor is the
   * asker, and the dispatcher is the asker too or an Agent that split the asker's work.
   */
  const toSelf = (card: CardRow) => card.assignee_kind === 'user' && card.assignee_id === card.origin_user_id
    && (card.dispatcher_kind === 'agent' || card.dispatcher_id === card.origin_user_id);
  /** Who may stop a card (migration 091's stop rule): the asker, or who dispatched; for an Agent, its owner. */
  const mayStop = async (tx: DbTransaction, session: DbSession, card: CardRow) => card.origin_user_id === session.userId
    || (card.dispatcher_kind === 'user' && card.dispatcher_id === session.userId)
    || (card.dispatcher_kind === 'agent' && (await sql<{ ok: boolean }>`select exists (select from agents a
        where a.tenant_id = ${card.tenant_id} and a.id = ${card.dispatcher_id} and a.owner_id = ${session.userId}) as ok`
      .execute(tx)).rows.at(0)?.ok === true);

  routes.get('/dispatch-cards', async (c) => {
    const session = c.get('session');
    const query = dispatchListQuery.safeParse({ ...(c.req.query('box') !== undefined && { box: c.req.query('box') }) });
    if (!query.success) throw new ApiError('BAD_REQUEST');
    const mine = (kind: string, id: string) => sql`((${sql.ref(kind)} = 'user' and ${sql.ref(id)} = ${session.userId})
      or (${sql.ref(kind)} = 'agent' and exists (select from agents a where a.tenant_id = c.tenant_id
        and a.id = ${sql.ref(id)} and a.owner_id = ${session.userId})))`;
    const filter = {
      mine: sql`${mine('c.assignee_kind', 'c.assignee_id')} and not ${unsentCard}`,
      waiting: sql`((c.origin_user_id = ${session.userId} and c.dispatcher_kind = 'agent')
        or (c.status = 'submitted' and c.reviewer_kind = 'user' and c.reviewer_id = ${session.userId}))`,
      sent: mine('c.dispatcher_kind', 'c.dispatcher_id'),
    }[query.data.box];
    const items = await withSession(db, session, async (tx) => {
      const levels = await readableLevels(sync, tx, session);
      if (levels.length === 0) return [];
      const rows = (await sql<CardRow>`select ${cardColumns} from dispatch_cards c
          join work_items w on w.tenant_id = c.tenant_id and w.id = c.work_item_id
        where c.tenant_id = ${session.tenantId} and ${filter}
          and c.data_level = any(${levels}::text[]) and w.data_level = any(${levels}::text[])
          and (not ${unsentCard} or c.origin_user_id = ${session.userId})
        order by c.updated_at desc, c.id limit 200`.execute(tx)).rows;
      const pending = await pendingTransfers(tx, session.tenantId, rows.map((row) => row.id));
      const now = new Date();
      return rows.map((row) => cardRecord(row, pending.get(row.id), now));
    });
    return c.json({ items: items.map((item) => dispatchCardRecord.parse(item)) });
  });

  routes.get('/dispatch-cards/:id', async (c) => {
    const session = c.get('session');
    const id = cardId(c.req.param('id'));
    const detail = await withSession(db, session, async (tx): Promise<DispatchCardDetail> => {
      const row = await readCard(tx, session, sync, id, false);
      // A card not sent on (over a cap, and maybe stopped before it was confirmed) is the asker's alone.
      if (row.unsent && row.origin_user_id !== session.userId) throw new ApiError('NOT_FOUND');
      const transfers = (await sql<TransferRow>`select * from dispatch_transfer_requests
        where tenant_id = ${session.tenantId} and card_id = ${id} order by created_at, id`.execute(tx)).rows;
      const events = (await sql<{ id: string; type: DispatchEventType; actor_kind: 'user' | 'agent' | 'system'; actor_id: string;
        return_code: ReturnCode | null; note: string | null; occurred_at: Date }>`select id, type, actor_kind, actor_id, return_code,
          note, occurred_at from dispatch_card_events where tenant_id = ${session.tenantId} and card_id = ${id}
        order by occurred_at, id`.execute(tx)).rows;
      // The upstream work as the reader may see it: RLS on work_items and agent_tasks, and the item's level.
      let parent: DispatchCardDetail['parent'] = { hidden: false, work_item_id: null, task_id: null };
      if (row.parent_work_item_id !== null || row.parent_task_id !== null) {
        const item = row.parent_work_item_id === null ? null : (await sql<{ data_level: DataLevel }>`select data_level from work_items
          where tenant_id = ${session.tenantId} and id = ${row.parent_work_item_id}`.execute(tx)).rows.at(0);
        const task = row.parent_task_id === null ? null : (await sql<{ id: string }>`select id from agent_tasks
          where tenant_id = ${session.tenantId} and id = ${row.parent_task_id}`.execute(tx)).rows.at(0);
        const itemVisible = row.parent_work_item_id === null
          || (item !== undefined && item !== null && await mayReadLevel(sync, tx, session, item.data_level));
        parent = itemVisible && (row.parent_task_id === null || task !== undefined)
          ? { hidden: false, work_item_id: row.parent_work_item_id, task_id: row.parent_task_id } : { hidden: true };
      }
      const pending = transfers.find((transfer) => transfer.status === 'pending');
      return {
        ...cardRecord(row, pending, new Date()), parent,
        handlers: row.handler_ids.map((value) => {
          const at = value.indexOf(':');
          return party(value.slice(0, at) as 'user' | 'agent', value.slice(at + 1));
        }),
        events: events.map((item) => ({ id: item.id, type: item.type, actor: item.actor_kind === 'system' ? { kind: 'system' as const }
          : party(item.actor_kind, item.actor_id),
          return_code: item.return_code, note: item.note, occurred_at: iso(item.occurred_at) })),
        transfers: transfers.map(transferRecord),
      };
    });
    return c.json(dispatchCardDetail.parse(detail));
  });

  routes.post('/dispatch-cards/:id/accept', async (c) => c.json(dispatchCardRecord.parse(
    await write(c, await parse(c.req.raw, dispatchVersioned), (tx, session, card) =>
      cards.accept(tx, session, card, personActor(session))))));

  routes.post('/dispatch-cards/:id/return', async (c) => {
    const raw = await readBody(c.req.raw);
    // A return without a written reason is its own answer (spec §5-13), not a generic bad request.
    if (raw instanceof Object && (!('reason' in raw) || typeof raw.reason !== 'string' || raw.reason.trim() === '')) {
      throw new ApiError('REASON_REQUIRED');
    }
    const body = dispatchReturn.safeParse(raw);
    if (!body.success) throw new ApiError('BAD_REQUEST');
    return c.json(dispatchCardRecord.parse(await write(c, body.data, (tx, session, card, input, refuseKeys) =>
      cards.giveBack(tx, session, card, personActor(session, refuseKeys), input))));
  });

  routes.post('/dispatch-cards/:id/transfer-requests', async (c) => {
    const body = await parse(c.req.raw, transferRequestCreate);
    const record = await write(c, body, (tx, session, card, input, refuseKeys) =>
      cards.askTransfer(tx, session, card, personActor(session, refuseKeys), input));
    return c.json(dispatchCardRecord.parse(record), 201);
  });

  const transferId = (value: string | undefined) => {
    const parsed = DispatchTransferId.safeParse(value);
    if (!parsed.success) throw new ApiError('NOT_FOUND');
    return parsed.data;
  };
  const pendingRequest = async (tx: DbTransaction, card: CardRow, id: string) => {
    const row = (await sql<TransferRow>`select * from dispatch_transfer_requests
      where tenant_id = ${card.tenant_id} and card_id = ${card.id} and id = ${id}`.execute(tx)).rows.at(0);
    if (!row) throw new ApiError('NOT_FOUND');
    if (row.status !== 'pending' || card.status !== 'transfer_pending') throw new ApiError('NOT_ALLOWED_NOW');
    return row;
  };
  const backFromRequest = (tx: DbTransaction, card: CardRow) => setStatus(tx, card, card.status_before_request ?? 'pending');

  routes.post('/dispatch-cards/:id/transfer-requests/:rid/withdraw', async (c) => {
    const rid = transferId(c.req.param('rid'));
    return c.json(dispatchCardRecord.parse(await write(c, await parse(c.req.raw, dispatchVersioned), async (tx, session, card) => {
      const request = await pendingRequest(tx, card, rid);
      if (request.from_kind !== 'user' || request.from_id !== session.userId) throw new ApiError('FORBIDDEN');
      await sql`update dispatch_transfer_requests set status = 'withdrawn' where tenant_id = ${card.tenant_id} and id = ${rid}`.execute(tx);
      await backFromRequest(tx, card);
      await event(tx, session, card, 'transfer_withdrawn');
    })));
  });

  routes.post('/dispatch-cards/:id/transfer-requests/:rid/decide', async (c) => {
    const rid = transferId(c.req.param('rid'));
    return c.json(dispatchCardRecord.parse(await write(c, await parse(c.req.raw, transferDecide), async (tx, session, card, input, refuseKeys) => {
      const decider = card.dispatcher_kind === 'user' ? card.dispatcher_id === session.userId : card.origin_user_id === session.userId;
      if (!decider) throw new ApiError('FORBIDDEN');
      const request = await pendingRequest(tx, card, rid);
      refuseKeys();
      if (!input.approve) {
        await sql`update dispatch_transfer_requests set status = 'rejected', decided_by_kind = 'user'
          where tenant_id = ${card.tenant_id} and id = ${rid}`.execute(tx);
        await backFromRequest(tx, card);
        await event(tx, session, card, 'transfer_rejected', { note: input.note ?? null });
        return;
      }
      if (card.transfer_count >= 3) throw new ApiError('TRANSFER_CAP');
      if (!await targetMayHold(tx, session, card, party(request.to_kind, request.to_id))) throw new ApiError('TARGET_CANNOT_READ');
      if (!await approve(tx, session, card, request, 'user')) throw new ApiError('NOT_ALLOWED_NOW');
    })));
  });

  routes.post('/dispatch-cards/:id/submit', async (c) => c.json(dispatchCardRecord.parse(
    await write(c, await parse(c.req.raw, dispatchSubmit), (tx, session, card, input, refuseKeys) =>
      cards.submit(tx, session, card, personActor(session, refuseKeys), input.summary)))));

  routes.post('/dispatch-cards/:id/confirm', async (c) => c.json(dispatchCardRecord.parse(
    await write(c, await parse(c.req.raw, dispatchVersioned), async (tx, session, card) => {
      if (card.origin_user_id !== session.userId) throw new ApiError('FORBIDDEN');
      requireStatus(card, 'needs_confirm');
      // Confirmed, it is the asker's own dispatch: still a target who may hold it, and no longer automatic.
      if (!await targetMayHold(tx, session, card, party(card.assignee_kind, card.assignee_id))) throw new ApiError('TARGET_CANNOT_READ');
      await passOn(tx, session, card, party(card.assignee_kind, card.assignee_id));
      await sql`update dispatch_cards set status = 'pending', auto = false
        where tenant_id = ${card.tenant_id} and id = ${card.id}`.execute(tx);
      await event(tx, session, card, 'confirmed');
    }, false, stoppedBeforeConfirm))));

  routes.post('/dispatch-cards/:id/redispatch', async (c) => c.json(dispatchCardRecord.parse(
    await write(c, await parse(c.req.raw, dispatchRedispatch), (tx, session, card, input) =>
      cards.redispatch(tx, session, card, personActor(session), input.to)))));

  routes.post('/dispatch-cards/:id/reclaim', async (c) => c.json(dispatchCardRecord.parse(
    await write(c, await parse(c.req.raw, dispatchReclaim), async (tx, session, card, input) => {
      if (card.origin_user_id !== session.userId) throw new ApiError('FORBIDDEN');
      requireStatus(card, 'pending', 'in_progress', 'transfer_pending');
      if (!card.reclaimable) throw new ApiError('NOT_ALLOWED_NOW');
      // Only the asker gets here, so the question is theirs to answer: it asks before their local content goes back to
      // someone else who dispatched the card.
      const words = await cardWords(tx, session, card.id);
      if ((words.local || words.localNotes) && input.share_local_content !== true
        && !await askersOwn(tx, session.tenantId, card.origin_user_id, partyKey(party(card.dispatcher_kind, card.dispatcher_id)))) {
        throw new ApiError('LOCAL_CONTENT_CONFIRM');
      }
      let transferWithdrawn = false;
      if (card.status === 'transfer_pending') {
        transferWithdrawn = (await sql<{ ok: boolean }>`select br_dispatch_reclaim_withdraw(${card.tenant_id}, ${card.id}) as ok`
          .execute(tx)).rows.at(0)?.ok === true;
        await backFromRequest(tx, card);
        if (transferWithdrawn) await event(tx, session, card, 'transfer_withdrawn');
      }
      await setStatus(tx, card, 'returned');
      await event(tx, session, card, 'returned', { returnCode: 'no_access', reclaimed: { transferWithdrawn } });
    }))));

  routes.post('/dispatch-cards/:id/cancel', async (c) => c.json(dispatchCardRecord.parse(
    await write(c, await parse(c.req.raw, dispatchCancel), async (tx, session, card, input, refuseKeys) => {
      if ((isExecutor(session, card) && !toSelf(card)) || !await mayStop(tx, session, card)) throw new ApiError('FORBIDDEN');
      requireStatus(card, 'needs_confirm', 'pending', 'in_progress', 'transfer_pending', 'returned', 'submitted');
      refuseKeys();
      // A card has one pending request at most (091 dispatch_transfer_one_pending).
      const asked = card.status === 'transfer_pending' ? (await sql<{ id: string }>`select id from dispatch_transfer_requests
        where tenant_id = ${card.tenant_id} and card_id = ${card.id} and status = 'pending'`.execute(tx)).rows.at(0)?.id : undefined;
      await setStatus(tx, card, 'stopped');
      await event(tx, session, card, 'stopped', { note: input.reason });
      if (asked !== undefined && (await sql<{ status: string }>`select status from dispatch_transfer_requests
        where tenant_id = ${card.tenant_id} and id = ${asked}`.execute(tx)).rows.at(0)?.status === 'withdrawn') {
        await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'dispatch.transfer_withdrawn',
          objectId: card.id, metadata: { status: 'transfer_pending', stopped: true } });
      }
    }, false, undefined, keyRefusalMessages.cardStop))));

  routes.post('/dispatch-cards/:id/review', async (c) => {
    const session = c.get('session');
    if (!limiter.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
    const id = cardId(c.req.param('id'));
    const refuse = (refused: 'not_reviewer' | 'card_changed' | 'not_submitted' | 'reason_required' | 'not_found') =>
      withSession(db, session, (tx) => audit.record(tx, { tenantId: session.tenantId, actorId: session.userId,
        action: 'dispatch.reviewed', objectId: id, metadata: { refused } }));
    const refusalOf = { NOT_FOUND: 'not_found', FORBIDDEN: 'not_reviewer', CARD_CHANGED: 'card_changed',
      NOT_SUBMITTED: 'not_submitted', REASON_REQUIRED: 'reason_required' } as const;
    const raw = await readBody(c.req.raw);
    try {
      // Sending back without a written reason is its own answer (spec §4), as on return; still 404 for a non-party.
      if (raw instanceof Object && 'accept' in raw && raw.accept === false
        && (!('note' in raw) || typeof raw.note !== 'string' || raw.note.trim() === '')) {
        await withSession(db, session, (tx) => readCard(tx, session, sync, id, false));
        throw new ApiError('REASON_REQUIRED');
      }
      const body = dispatchReview.safeParse(raw);
      if (!body.success) throw new ApiError('BAD_REQUEST');
      return c.json(dispatchCardRecord.parse(await write(c, body.data, (tx, s, card, input, refuseKeys) =>
        cards.review(tx, s, card, personActor(s, refuseKeys), input), true)));
    } catch (error) {
      if (error instanceof ApiError && error.code in refusalOf) await refuse(refusalOf[error.code as keyof typeof refusalOf]);
      throw error;
    }
  });

  routes.get('/dispatch-cards/:id/result', async (c) => {
    const session = c.get('session');
    const id = cardId(c.req.param('id'));
    const result = await withSession(db, session, async (tx) => {
      await readCard(tx, session, sync, id, false);
      const row = (await sql<{ id: string; card_id: string; work_item_id: string; space_id: string | null; summary: string;
        accepted_by_kind: AcceptedByKind; accepted_by_id: string | null; accepted_at: Date }>`select id, card_id, work_item_id,
          space_id, summary, accepted_by_kind, accepted_by_id, accepted_at from dispatch_results
        where tenant_id = ${session.tenantId} and card_id = ${id}`.execute(tx)).rows.at(0);
      if (row === undefined) throw new ApiError('NOT_FOUND');
      return { ...row, accepted_at: iso(row.accepted_at) };
    });
    return c.json(dispatchResult.parse(result));
  });

  const mayWriteNote = async (tx: DbTransaction, session: DbSession, parent: string) =>
    await changesWork(tx) &&
    (await sql<{ ok: boolean }>`select exists (select from work_items w where w.tenant_id = ${session.tenantId}
        and w.id = ${parent} and w.owner_id = ${session.userId})
      or exists (select from dispatch_cards c where c.tenant_id = ${session.tenantId} and c.parent_work_item_id = ${parent}
        and c.dispatcher_kind = 'user' and c.dispatcher_id = ${session.userId}) as ok`.execute(tx)).rows.at(0)?.ok === true;

  const rollupOf = async (tx: DbTransaction, session: DbSession, parent: string) => {
    const row = (await sql<{ id: string; parent_work_item_id: string; space_id: string | null; note: string | null;
      note_by_kind: 'user' | 'agent' | null; note_by_id: string | null; version: number; updated_at: Date }>`
      select r.id, r.parent_work_item_id, r.space_id, r.note, r.note_by_kind, r.note_by_id, r.version, r.updated_at
        from dispatch_rollups r
       where r.tenant_id = ${session.tenantId} and r.parent_work_item_id = ${parent}`.execute(tx)).rows.at(0);
    if (row === undefined) throw new ApiError('NOT_FOUND');
    // Every child card's id, for a rollup reader only (definer); titles and status come through RLS below.
    const children = (await sql<{ card_id: string }>`select card_id from br_dispatch_rollup_cards(${parent})`.execute(tx)).rows;
    const visible = new Map((await sql<CardRow>`select ${cardColumns} from dispatch_cards c
        join work_items w on w.tenant_id = c.tenant_id and w.id = c.work_item_id
      where c.tenant_id = ${session.tenantId} and c.parent_work_item_id = ${parent}`.execute(tx)).rows.map((card) => [card.id, card]));
    const links = [];
    for (const { card_id: cardKey } of children) {
      const card = visible.get(cardKey);
      // As in the list and the detail, a card its asker never sent on is theirs alone; while it waits, no link shows it.
      links.push(card !== undefined && card.status !== 'needs_confirm' && (!card.unsent || card.origin_user_id === session.userId)
        && await mayReadLevel(sync, tx, session, cardLevel(card))
        ? { visible: true as const, card_id: card.id, work_item_id: card.work_item_id, title: card.title, status: card.status,
          accepted_at: isoOrNull(card.accepted_at) }
        : { visible: false as const });
    }
    return dispatchRollup.parse({
      id: row.id, parent_work_item_id: row.parent_work_item_id, space_id: row.space_id, note: row.note,
      note_by: row.note_by_kind !== null && row.note_by_id !== null ? party(row.note_by_kind, row.note_by_id) : null,
      can_edit: await mayWriteNote(tx, session, parent), links, version: row.version, updated_at: iso(row.updated_at),
    });
  };

  const workItemId = (value: string | undefined) => {
    const parsed = WorkItemId.safeParse(value);
    if (!parsed.success) throw new ApiError('NOT_FOUND');
    return parsed.data;
  };

  routes.get('/work-items/:id/rollup', async (c) => {
    const session = c.get('session');
    const parent = workItemId(c.req.param('id'));
    return c.json(await withSession(db, session, (tx) => rollupOf(tx, session, parent)));
  });

  routes.put('/work-items/:id/rollup/note', async (c) => {
    const session = c.get('session');
    if (!limiter.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
    const parent = workItemId(c.req.param('id'));
    const input = await parse(c.req.raw, rollupNoteUpdate);
    return c.json(await guarded(() => withSession(db, session, async (tx) => {
      await cards.writeNote(tx, session, party('user', session.userId), parent, input, () => mayWriteNote(tx, session, parent));
      return rollupOf(tx, session, parent);
    })));
  });

  return routes;
}

