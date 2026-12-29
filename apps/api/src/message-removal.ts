import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { sql } from 'kysely';
import {
  messageRemovalCreate, messageRemovalDecision, messageRemovalList, messageRemovalReasonLabels, messageRemovalRecord,
} from '@brain-ripple/contracts/chat';
import type { MessageRemoval, MessageRemovalReason } from '@brain-ripple/contracts/chat';
import { tellRewrittenThreads } from './agent-conversations.ts';
import type { Audit } from './audit-port.ts';
import type { AuthzSync } from './authz-sync.ts';
import { notify } from './chat.ts';
import { withSession } from './db.ts';
import type { DbSession, DbTransaction, openDb } from './db.ts';
import { ApiError, readBody } from './http.ts';
import { tierNames } from './tier-names.ts';
import { lockMembership } from './members.ts';
import type { Orchestrator } from './orchestration.ts';
import { lockMessageCopies } from './promotions.ts';
import { slidingWindowLimiter } from './rate-limit.ts';
import type { RateLimiter } from './rate-limit.ts';

type Db = ReturnType<typeof openDb>;

export interface MessageRemovalOptions {
  sync: AuthzSync;
  orchestrator?: Orchestrator;
  /** Requests and decisions per person; default 20 a minute. */
  limiter?: RateLimiter;
}

interface RemovalRow {
  id: string; message_id: string; channel_id: string; author_id: string; requested_by: string;
  reason: MessageRemovalReason; status: MessageRemoval['status']; sole_core: boolean; created_at: Date;
  expires_at: Date; decided_by: string | null; decided_at: Date | null;
}

const iso = (value: Date | null) => value === null ? null : value.toISOString();
interface Applied { sent: string[]; summaries: string[]; topicToCheck: boolean }
const view = (row: RemovalRow, applied: Applied = { sent: [], summaries: [], topicToCheck: false }) => messageRemovalRecord.parse({
  ...row, created_at: iso(row.created_at), expires_at: iso(row.expires_at), decided_at: iso(row.decided_at),
  sent_task_ids: applied.sent, summary_ids_to_check: applied.summaries,
  ...(applied.topicToCheck ? { topic_to_check: true } : {}),
});
interface TouchedTask { id: string; origin_user_id: string; status: string; sent: boolean }
interface Removed {
  channel_id: string; tasks: TouchedTask[]; summaries: number; unlinked_summary_ids: string[];
  topic_renamed: boolean; topic_message_count: number;
  promoted_objects: number;
  memories: number;
}
const finishedStates = new Set(['succeeded', 'failed', 'cancelled', 'stopped', 'blocked_policy']);
/** Left on a task that was sent and is still open (to its asker); the core members get its id in the answer. */
export const removedReferenceNotice = '引用的訊息已被管理員移除。這項工作的內容已經送給執行端，收不回來；需要時請管理員用「停止」。';

async function parse<T>(request: Request, schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }) {
  const result = schema.safeParse(await readBody(request));
  if (!result.success) throw new ApiError('BAD_REQUEST');
  return result.data;
}

async function coreMembers(tx: DbTransaction) {
  return (await sql<{ user_id: string }>`select user_id from br_core_tier_tenure()`.execute(tx)).rows.map((row) => row.user_id);
}

// No FOR UPDATE: it would apply the decide policy, which hides decided requests (409, not 404). The decision's
// update below only takes a row that is still pending, so of two people deciding at once only one wins.
async function removal(tx: DbTransaction, session: DbSession, id: string) {
  return (await sql<RemovalRow>`select * from message_removals where tenant_id = ${session.tenantId} and id = ${id}`
    .execute(tx)).rows.at(0);
}

export async function retryDeadlockOnce<T>(work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === '40P01') return work();
    throw error;
  }
}

export function messageRemovalRoutes(db: Db, audit: Audit, { sync, orchestrator, limiter }: MessageRemovalOptions) {
  const slots = limiter ?? slidingWindowLimiter(20, 60_000);
  const routes = new Hono<{ Variables: { session: DbSession } }>();
  const takeSlot = (session: DbSession) => {
    if (!slots.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
  };
  const param = (value: string | undefined) => {
    if (!value) throw new ApiError('NOT_FOUND');
    return value;
  };
  // Core only: OpenFGA (manage_tiers is core) and, underneath, the RLS policies and functions of migrations 047 and 048.
  const requireCore = (tx: DbTransaction, session: DbSession) => sync.require(tx, session, 'manage_tiers');

  const record = (tx: DbTransaction, session: DbSession, row: RemovalRow,
    action: 'message.removal_requested' | 'message.removal_rejected' | 'message.removal_withdrawn'
      | 'message.removal_expired' | 'message.removed',
    tasks?: {
      task_count: number; sent_task_count: number; summary_count: number; unlinked_summary_count: number;
      topic_message_count: number; promoted_object_count: number; memory_count: number;
    }) =>
    audit.record(tx, {
      tenantId: session.tenantId, actorId: action === 'message.removal_expired' ? null : session.userId, action,
      objectId: row.message_id,
      metadata: { conversation_id: row.channel_id, request_id: row.id, reason: row.reason,
        ...(row.sole_core && action === 'message.removed' ? { sole_core: true as const } : {}), ...tasks },
    });

  /** Tells the other core members, as each of them (staff_messages belong to their owner). Ids and the reason only. */
  const tellOthers = async (tx: DbTransaction, session: DbSession, cores: string[], body: string) => {
    if (!orchestrator) return;
    for (const recipient of cores) {
      if (recipient === session.userId) continue;
      await sql`select set_config('app.user_id', ${recipient}, true)`.execute(tx);
      await orchestrator.staffSay(tx, { tenantId: session.tenantId, userId: recipient }, 'staff', body);
    }
    await sql`select set_config('app.user_id', ${session.userId}, true)`.execute(tx);
  };

  const endQuestion = async (tx: DbTransaction, session: DbSession, messageId: string) => {
    const ended = (await sql<{ task_id: string; origin_user_id: string; agent_id: string; was: string }>`select * from
      br_a2a_question_removed(${messageId})`.execute(tx)).rows;
    const agentIds = [...new Set(ended.map((task) => task.agent_id))].sort();
    for (const agentId of agentIds) await sql`select br_refresh_agent_status(${agentId})`.execute(tx);
    return async () => {
      for (const task of ended) {
        await audit.record(tx, {
          tenantId: session.tenantId, actorId: session.userId, action: 'task.status_changed', objectId: task.task_id,
          metadata: { from: task.was, to: 'cancelled' },
        });
        await orchestrator?.notice(tx, session, 'task.updated', task.task_id, task.origin_user_id);
      }
      for (const agentId of agentIds) await orchestrator?.notice(tx, session, 'agent.status', agentId);
    };
  };

  const apply = async (tx: DbTransaction, session: DbSession, row: RemovalRow): Promise<Applied> => {
    const result = (await sql<{ removed: Removed }>`select br_remove_message(${row.id}) as removed`.execute(tx)).rows.at(0)?.removed;
    if (result?.channel_id !== row.channel_id) throw new Error('Removed message is in another channel');
    const questionEnded = await endQuestion(tx, session, row.message_id);
    const sent = result.tasks.filter((task) => task.sent && !finishedStates.has(task.status));
    if (orchestrator) {
      for (const task of sent) {
        await sql`select set_config('app.user_id', ${task.origin_user_id}, true)`.execute(tx);
        await orchestrator.staffSay(tx, { tenantId: session.tenantId, userId: task.origin_user_id }, 'staff',
          removedReferenceNotice, { task_id: task.id });
      }
      await sql`select set_config('app.user_id', ${session.userId}, true)`.execute(tx);
    }
    await tellRewrittenThreads(tx, session, result.tasks);
    await questionEnded();
    await tx.insertInto('events').values({
      id: 'evt_' + randomUUID(), tenant_id: session.tenantId, object_type: 'message', object_id: row.message_id,
      actor_id: session.userId, type: 'updated', payload: { channel_id: row.channel_id, removed: 'admin', reason: row.reason },
    }).execute();
    await record(tx, session, row, 'message.removed', {
      task_count: result.tasks.length, sent_task_count: sent.length, summary_count: result.summaries,
      unlinked_summary_count: result.unlinked_summary_ids.length, topic_message_count: result.topic_message_count,
      promoted_object_count: result.promoted_objects,
      memory_count: result.memories,
    });
    if (result.topic_renamed) {
      await notify(tx, { tenant_id: session.tenantId, scope: 'channel', conversation_id: row.channel_id, kind: 'topic.renamed', message_id: row.message_id });
    }
    await notify(tx, { tenant_id: session.tenantId, scope: 'channel', conversation_id: row.channel_id, kind: 'message.deleted', message_id: row.message_id });
    return { sent: sent.map((task) => task.id), summaries: result.unlinked_summary_ids, topicToCheck: !result.topic_renamed };
  };

  const lockMessage = async (tx: DbTransaction, session: DbSession, messageId: string) => {
    await lockMessageCopies(tx, session.tenantId, [messageId], 'removal');
    await sql`select br_lock_message_tasks(${messageId})`.execute(tx);
  };

  // A pending request past its 7 days is closed as expired (with its audit record) the next time anyone touches it.
  const expire = async (tx: DbTransaction, session: DbSession) => {
    const rows = (await sql<RemovalRow>`update message_removals set status = 'expired', decided_at = now()
      where tenant_id = ${session.tenantId} and status = 'pending' and expires_at <= now() returning *`.execute(tx)).rows;
    for (const row of rows) await record(tx, session, row, 'message.removal_expired');
  };

  routes.post('/messages/:id/removal', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const messageId = param(c.req.param('id'));
    const { reason } = await parse(c.req.raw, messageRemovalCreate);
    const created = await retryDeadlockOnce(() => withSession(db, session, async (tx) => {
      await requireCore(tx, session);
      // The core count decides between asking a second member and removing at once; it must not change under us.
      await lockMembership(tx, session.tenantId);
      await lockMessage(tx, session, messageId);
      await expire(tx, session);
      const target = (await sql<{ channel_id: string; author_id: string; removed: boolean }>`select * from
        br_message_removal_target(${messageId})`.execute(tx)).rows.at(0);
      if (!target) throw new ApiError('NOT_FOUND');
      if (target.removed) throw new ApiError('CONFLICT', '這則訊息已經移除。');
      const cores = await coreMembers(tx);
      const soleCore = cores.length === 1 && cores[0] === session.userId;
      const id = 'mrm_' + randomUUID().replaceAll('-', '');
      const inserted = (await sql<RemovalRow>`insert into message_removals (id, tenant_id, message_id, channel_id,
          author_id, requested_by, reason, status, sole_core, expires_at)
        values (${id}, ${session.tenantId}, ${messageId}, ${target.channel_id}, ${target.author_id}, ${session.userId},
          ${reason}, 'pending', ${soleCore}, clock_timestamp() + interval '168 hours')
        on conflict (tenant_id, message_id) where status = 'pending' do nothing returning *`.execute(tx)).rows.at(0);
      if (!inserted) throw new ApiError('CONFLICT', '這則訊息已經有一個待確認的移除申請。');
      await record(tx, session, inserted, 'message.removal_requested');
      if (!soleCore) {
        const { core } = await tierNames(tx, session.tenantId);
        await tellOthers(tx, session, cores,
          `有一位${core}申請移除一則頻道訊息（原因：${messageRemovalReasonLabels[reason]}），需要另一位${core}確認。申請編號 ${id}。`);
        return inserted;
      }
      const decided = (await sql<RemovalRow>`update message_removals set status = 'removed', decided_by = ${session.userId},
          decided_at = now() where tenant_id = ${session.tenantId} and id = ${id} returning *`.execute(tx)).rows.at(0);
      if (!decided) throw new Error('Removal request is missing');
      return { row: decided, applied: await apply(tx, session, decided) };
    }));
    return c.json('row' in created ? view(created.row, created.applied) : view(created), 201);
  });

  routes.get('/message-removals', async (c) => {
    const session = c.get('session');
    const rows = await withSession(db, session, async (tx) => {
      await requireCore(tx, session);
      await expire(tx, session);
      return (await sql<RemovalRow>`select * from message_removals where tenant_id = ${session.tenantId}
        and status = 'pending' order by created_at, id`.execute(tx)).rows;
    });
    return c.json(messageRemovalList.parse({ items: rows.map((row) => view(row)) }));
  });

  routes.post('/message-removals/:id/decision', async (c) => {
    const session = c.get('session');
    takeSlot(session);
    const requestId = param(c.req.param('id'));
    const { decision } = await parse(c.req.raw, messageRemovalDecision);
    const decided = await retryDeadlockOnce(() => withSession(db, session, async (tx) => {
      await requireCore(tx, session);
      await lockMembership(tx, session.tenantId);
      const asked = await removal(tx, session, requestId);
      if (asked) await lockMessage(tx, session, asked.message_id);
      await expire(tx, session);
      const row = await removal(tx, session, requestId);
      if (!row) throw new ApiError('NOT_FOUND');
      // Not thrown here: a request that just expired must stay closed (and audited) when we answer 409.
      if (row.status !== 'pending') return null;
      const own = row.requested_by === session.userId;
      if (decision === 'withdraw' && !own) throw new ApiError('FORBIDDEN');
      let soleCore = false;
      if (decision !== 'withdraw' && own) {
        const cores = await coreMembers(tx);
        if (!(cores.length === 1 && cores[0] === session.userId)) throw new ApiError('FORBIDDEN');
        soleCore = decision === 'confirm';
      }
      const status = { confirm: 'removed', reject: 'rejected', withdraw: 'withdrawn' }[decision];
      const updated = (await sql<RemovalRow>`update message_removals set status = ${status}, decided_by = ${session.userId},
          decided_at = now()${soleCore ? sql`, sole_core = true` : sql``}
        where tenant_id = ${session.tenantId} and id = ${requestId} and status = 'pending'
        returning *`.execute(tx)).rows.at(0);
      if (!updated) throw new ApiError('CONFLICT', '這個申請已經處理過或已過期。');
      if (decision === 'confirm') {
        if ((await sql<{ removed: boolean }>`select removed from br_message_removal_target(${row.message_id})`.execute(tx)).rows[0]?.removed) {
          throw new ApiError('CONFLICT', '這則訊息已經移除。');
        }
        return { row: updated, applied: await apply(tx, session, updated) };
      }
      await record(tx, session, updated, decision === 'reject' ? 'message.removal_rejected' : 'message.removal_withdrawn');
      return { row: updated, applied: undefined };
    }));
    if (!decided) throw new ApiError('CONFLICT', '這個申請已經處理過或已過期。');
    return c.json(view(decided.row, decided.applied));
  });

  return routes;
}

