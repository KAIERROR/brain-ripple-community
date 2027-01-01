import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { sql } from 'kysely';
import { workItemClaim } from '@brain-ripple/contracts/work-graph';
import { dataLevel, maxActionForUse, useAllows } from '@brain-ripple/contracts/policy';
import type { DataLevel } from '@brain-ripple/contracts/policy';
import type { AgentAccess } from './agents.ts';
import type { Audit } from './audit-port.ts';
import type { AuthzSync } from './authz-sync.ts';
import type { DbSession, DbTransaction, openDb } from './db.ts';
import { withSession } from './db.ts';
import { ApiError, readBody } from './http.ts';
import { tierNames } from './tier-names.ts';
import type { Orchestrator } from './orchestration.ts';
import type { RateLimiter } from './rate-limit.ts';

/** The data levels the person may read now (read_<level>, each asked on its own). AuthzUnavailable propagates. */
export async function readableLevels(sync: AuthzSync, tx: DbTransaction, session: DbSession): Promise<DataLevel[]> {
  const levels: DataLevel[] = [];
  for (const level of dataLevel.options) if (await sync.check(tx, session, `read_${level}`)) levels.push(level);
  return levels;
}

/** Whether the person may read one level now. AuthzUnavailable propagates. */
export function mayReadLevel(sync: AuthzSync, tx: DbTransaction, session: DbSession, level: DataLevel) {
  return sync.check(tx, session, `read_${level}`);
}

/**
 * Whether the person changes work data: inner and core only. The claim list, claim, release and status change ask this, and so do
 * the rollup (can_edit), the route that writes its note, and the Bridge: before a card goes under a parent work item, before its
 * note is written, and before a claim names the parent for one. For the note, br_dispatch_rollup_guard (migration 215) asks the
 * same tiers of the app role.
 */
export async function changesWork(tx: DbTransaction) {
  return (await sql<{ ok: boolean }>`select coalesce(br_read_rank() >= 3, false) as ok`.execute(tx)).rows[0].ok;
}

/** Refuses outer and guest a change of work data. */
export async function mustChangeWork(tx: DbTransaction, tenantId: string) {
  if (!await changesWork(tx)) {
    const { outer, guest } = await tierNames(tx, tenantId);
    throw new ApiError('FORBIDDEN', `${outer}和${guest}不能改工作資料的狀態。`);
  }
}

export type AgentTakeRefusal = 'not_usable' | 'not_assignable' | 'over_ceiling';

/**
 * Whether the person may have this Agent do work at `level` (AG-2; shared so W-1 can ask the same for someone else's
 * Agent): the person may use it at assign or above (their own 幕僚 and personal Agents, or a company Agent they were
 * given), and the same one-agent chain check an assignment gets (chainRefusal: a company Agent's stored position must
 * match and hold read_<level>; a personal Agent or 幕僚 must be the person's own and runs at their level, which the
 * caller checked). null = allowed. AuthzUnavailable propagates (503, fail closed).
 */
export async function agentTakeRefusal(
  access: AgentAccess, orchestrator: Orchestrator, tx: DbTransaction, session: DbSession, agentId: string, level: DataLevel,
): Promise<AgentTakeRefusal | null> {
  const use = await access.confirmedLevelOf(tx, session, agentId);
  if (!use) return 'not_usable';
  if (!useAllows(use.level, maxActionForUse.assign)) return 'not_assignable';
  const refusal = await orchestrator.chainRefusal(tx, session, {
    chain: [{ kind: 'agent', id: agentId }], dataLevel: level, actionLevel: maxActionForUse.assign,
  });
  return refusal ? 'over_ceiling' : null;
}

const refusalMessage: Record<AgentTakeRefusal, string> = {
  not_usable: '你不能使用這個 Agent。',
  not_assignable: '你對這個 Agent 只能提問，不能交辦工作。',
  over_ceiling: '這個 Agent 的職位不能處理這張工作的資料等級。',
};

interface ClaimRow {
  id: string; status: string; owner_id: string; data_level: DataLevel;
  claimed_by_user_id: string | null; claimed_agent_id: string | null;
}

export function workClaimRoutes(db: ReturnType<typeof openDb>, audit: Audit, deps: {
  sync: AuthzSync; access: AgentAccess; orchestrator: Orchestrator; limiter: RateLimiter;
  /** The graph routes' answer for one work item (drops internal fields). */
  publicRow: (row: Record<string, unknown>) => unknown;
}) {
  const routes = new Hono<{ Variables: { session: DbSession } }>();
  const { sync, access, orchestrator, limiter, publicRow } = deps;

  // The item as the person may see it: missing, in another company (RLS) or above their level all read as 404.
  const visible = async (tx: DbTransaction, session: DbSession, id: string, lock: boolean) => {
    const row = (await sql<ClaimRow>`select id, status, owner_id, data_level, claimed_by_user_id, claimed_agent_id
      from work_items where tenant_id = ${session.tenantId} and id = ${id}
      ${lock ? sql`for update` : sql``}`.execute(tx)).rows.at(0);
    if (!row || !await mayReadLevel(sync, tx, session, row.data_level)) throw new ApiError('NOT_FOUND');
    return row;
  };

  const record = async (tx: DbTransaction, session: DbSession, row: ClaimRow, after: ClaimRow, claim: boolean) => {
    await tx.insertInto('events').values({
      id: 'evt_' + randomUUID(), tenant_id: session.tenantId, object_type: 'work_item', object_id: row.id,
      actor_id: session.userId, type: 'status_changed', payload: {
        before: { status: row.status, claimed_by_user_id: row.claimed_by_user_id },
        after: { status: after.status, claimed_by_user_id: after.claimed_by_user_id },
        ...(claim ? { claim: true } : { release: true }),
      },
    }).execute();
    const agentId = claim ? after.claimed_agent_id : row.claimed_agent_id;
    await audit.record(tx, {
      tenantId: session.tenantId, actorId: session.userId, objectId: row.id,
      action: claim ? 'work_item.claimed' : 'work_item.released',
      metadata: { from: row.status, to: after.status, ...(agentId ? { agent_id: agentId } : {}) },
    });
  };

  routes.post('/work-items/:id/claim', async (c) => {
    const session = c.get('session');
    if (!limiter.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
    const id = c.req.param('id');
    const input = workItemClaim.safeParse(await readBody(c.req.raw));
    if (!input.success) throw new ApiError('BAD_REQUEST');
    const agentId = input.data.agent_id ?? null;
    const item = await withSession(db, session, async (tx) => {
      const row = await visible(tx, session, id, false);
      if (agentId) {
        const refusal = await agentTakeRefusal(access, orchestrator, tx, session, agentId, row.data_level);
        if (refusal) throw new ApiError('FORBIDDEN', refusalMessage[refusal]);
      }
      await mustChangeWork(tx, session.tenantId);
      // One claimer: only an open item nobody holds changes. Who and when: the trigger stamps them again.
      const claimed = (await sql<ClaimRow & Record<string, unknown>>`update work_items
        set status = 'in_progress', updated_at = clock_timestamp(), claimed_by_user_id = ${session.userId},
          claimed_agent_id = ${agentId}, claimed_at = clock_timestamp(), claim_source = 'self'
        where tenant_id = ${session.tenantId} and id = ${id} and status = 'open' and claimed_by_user_id is null
        returning *`.execute(tx)).rows.at(0);
      if (!claimed) {
        const now = await visible(tx, session, id, false);
        throw new ApiError('CONFLICT', now.claimed_by_user_id === session.userId ? '你已經領取這張工作。'
          : now.claimed_by_user_id ? '這張工作已被別人領走。' : '這張工作不在待領取狀態。');
      }
      await record(tx, session, row, claimed, true);
      return claimed;
    });
    return c.json(publicRow(item));
  });

  routes.post('/work-items/:id/release', async (c) => {
    const session = c.get('session');
    if (!limiter.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
    const id = c.req.param('id');
    const body = await readBody(c.req.raw);
    if (typeof body !== 'object' || body === null || Array.isArray(body) || Object.keys(body).length > 0) {
      throw new ApiError('BAD_REQUEST');
    }
    const item = await withSession(db, session, async (tx) => {
      await visible(tx, session, id, false);
      await mustChangeWork(tx, session.tenantId);
      const row = await visible(tx, session, id, true);
      if (!row.claimed_by_user_id || row.status !== 'in_progress') {
        throw new ApiError('CONFLICT', '這張工作目前沒有人領取。');
      }
      if (session.userId !== row.claimed_by_user_id && session.userId !== row.owner_id) {
        throw new ApiError('FORBIDDEN', '只有領取的人或負責人可以釋出。');
      }
      const released = (await sql<ClaimRow & Record<string, unknown>>`update work_items
        set status = 'open', updated_at = clock_timestamp(), claimed_by_user_id = null, claimed_agent_id = null,
          claimed_at = null, claim_source = null
        where tenant_id = ${session.tenantId} and id = ${id} returning *`.execute(tx)).rows[0];
      await record(tx, session, row, released, false);
      return released;
    });
    return c.json(publicRow(item));
  });

  return routes;
}

