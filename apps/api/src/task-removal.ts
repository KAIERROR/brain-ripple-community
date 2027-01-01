import { Hono } from 'hono';
import { sql } from 'kysely';
import { messageRemovalReasonLabels } from '@brain-ripple/contracts/chat';
import type { MessageRemovalReason } from '@brain-ripple/contracts/chat';
import {
  taskRemovalCreate, taskRemovalRecord, taskRemovedAttachmentSentNotice, taskRemovedCardsNotice, taskRemovedHandoffSentNotice,
} from '@brain-ripple/contracts/dm';
import { tellRewrittenThreads } from './agent-conversations.ts';
import type { Audit } from './audit-port.ts';
import type { AuthzSync } from './authz-sync.ts';
import { notify } from './chat.ts';
import { withSession } from './db.ts';
import type { DbSession, DbTransaction, openDb } from './db.ts';
import { ApiError, readBody } from './http.ts';
import { tierNames } from './tier-names.ts';
import { retryDeadlockOnce } from './message-removal.ts';
import type { Orchestrator } from './orchestration.ts';
import { slidingWindowLimiter } from './rate-limit.ts';
import type { RateLimiter } from './rate-limit.ts';

type Db = ReturnType<typeof openDb>;

export interface TaskRemovalOptions {
  sync: AuthzSync;
  orchestrator?: Orchestrator;
  /** Removals per person; default 20 a minute. */
  limiter?: RateLimiter;
}

type Outcome = 'removed' | 'not_found' | 'not_finished' | 'already_removed';
interface OutputRemoved {
  outcome: Outcome; origin_user_id: string; removed_at: string; staff_messages: number; summaries: number;
  events: number; cards: number;
  /** Notes the Agent had saved from the task (a count only). */
  memories: number;
  /** The channel 幕僚 summaries that changed. */
  channel_messages: { message_id: string; channel_id: string }[];
  /** The tasks its Agent handed work to, also by a dispatch card or a 幕僚 plan; open_and_sent: a runner still works on the
   *  removed instructions. */
  handed_off: { id: string; open_and_sent: boolean }[];
  /** The dispatch cards it had sent out (a count only). */
  dispatched_cards: number;
}
interface AttachmentRemoved {
  outcome: Outcome; task_id: string; owner_id: string; origin_user_id: string; status: string; sent: boolean;
  removed_at: string;
}

// Finished: nothing runs any more (as in message-removal.ts).
const finishedStates = new Set(['succeeded', 'failed', 'cancelled', 'stopped', 'blocked_policy']);

/** `core` is what the workspace calls its core tier. */
export const outputRemovedNotice = (reason: MessageRemovalReason, core: string) =>
  `${core}移除了你一項工作的執行成果（原因：${messageRemovalReasonLabels[reason]}）。工作本身還在，成果改成「已由管理員移除」。`;
export const taskRemovedMemoriesNotice = 'Agent 從這項工作記下的筆記也一起刪了。';
export const attachmentRemovedNotice = (reason: MessageRemovalReason, core: string) =>
  `${core}移除了你在一項工作上傳的附檔（原因：${messageRemovalReasonLabels[reason]}）。檔案已經刪除，不能再下載。`;

export function taskRemovalRoutes(db: Db, audit: Audit, { sync, orchestrator, limiter }: TaskRemovalOptions) {
  const slots = limiter ?? slidingWindowLimiter(20, 60_000);
  const routes = new Hono<{ Variables: { session: DbSession } }>();

  const begin = async (request: Request, session: DbSession, id: string | undefined) => {
    if (!slots.take(session.tenantId + ':' + session.userId)) throw new ApiError('RATE_LIMITED');
    if (!id) throw new ApiError('NOT_FOUND');
    const body = taskRemovalCreate.safeParse(await readBody(request));
    if (!body.success) throw new ApiError('BAD_REQUEST');
    return body.data.reason;
  };
  // Core only: OpenFGA (manage_tiers is core) and, underneath, the functions of migrations 132 and 169 (br_is_admin).
  const requireCore = (tx: DbTransaction, session: DbSession) => sync.require(tx, session, 'manage_tiers');

  /** A 幕僚 notice to one person, as that person (staff_messages belong to their owner). */
  const tell = async (tx: DbTransaction, session: DbSession, userId: string, body: string, taskId: string, changed: string[] = []) => {
    if (!orchestrator) return;
    await sql`select set_config('app.user_id', ${userId}, true)`.execute(tx);
    await orchestrator.staffSay(tx, { tenantId: session.tenantId, userId }, 'staff', body, { task_id: taskId });
    // changed: their other tasks whose text changed too, so an open screen reads them again.
    for (const id of [taskId, ...changed]) await orchestrator.notice(tx, { tenantId: session.tenantId, userId }, 'task.updated', id);
    await sql`select set_config('app.user_id', ${session.userId}, true)`.execute(tx);
  };

  const refuse = (outcome: Outcome) => {
    if (outcome === 'not_found') throw new ApiError('NOT_FOUND');
    if (outcome === 'already_removed') throw new ApiError('CONFLICT', '這項已經移除。');
    if (outcome === 'not_finished') throw new ApiError('CONFLICT', '工作還沒結束，結束後才能移除它的成果。');
  };

  routes.post('/tasks/:id/output-removal', async (c) => {
    const session = c.get('session');
    const taskId = c.req.param('id');
    const reason = await begin(c.req.raw, session, taskId);
    const removed = await retryDeadlockOnce(() => withSession(db, session, async (tx) => {
      await requireCore(tx, session);
      const result = (await sql<{ removed: OutputRemoved }>`select br_remove_task_output(${taskId}) as removed`
        .execute(tx)).rows.at(0)?.removed;
      if (!result) throw new Error('br_remove_task_output returned nothing');
      refuse(result.outcome);
      const sentToOpen = result.handed_off.some((task) => task.open_and_sent);
      await audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'task.output_removed', objectId: taskId,
        metadata: { task_id: taskId, reason, single_actor: true, staff_message_count: result.staff_messages,
          summary_count: result.summaries, event_count: result.events, card_count: result.cards,
          memory_count: result.memories, handoff_count: result.handed_off.length, sent_to_open_task: sentToOpen },
      });
      for (const message of result.channel_messages) {
        await notify(tx, { tenant_id: session.tenantId, scope: 'channel', conversation_id: message.channel_id,
          kind: 'message.edited', message_id: message.message_id });
      }
      const { core } = await tierNames(tx, session.tenantId);
      await tell(tx, session, result.origin_user_id, outputRemovedNotice(reason, core)
        + (result.memories ? taskRemovedMemoriesNotice : '')
        + (result.dispatched_cards ? taskRemovedCardsNotice(core) : '') + (sentToOpen ? taskRemovedHandoffSentNotice(core) : ''), taskId, result.handed_off.map((task) => task.id));
      await tellRewrittenThreads(tx, session, [taskId, ...result.handed_off.map((task) => task.id)]
        .map((id) => ({ id, origin_user_id: result.origin_user_id })));
      return { at: result.removed_at, sentToOpen };
    }));
    return c.json(taskRemovalRecord.parse({
      target: 'output', task_id: taskId, attachment_id: null, reason, removed_by: session.userId,
      removed_at: new Date(removed.at).toISOString(), sent_to_open_task: removed.sentToOpen,
    }));
  });

  routes.post('/attachments/:id/removal', async (c) => {
    const session = c.get('session');
    const attachmentId = c.req.param('id');
    const reason = await begin(c.req.raw, session, attachmentId);
    const removed = await retryDeadlockOnce(() => withSession(db, session, async (tx) => {
      await requireCore(tx, session);
      const result = (await sql<{ removed: AttachmentRemoved }>`select br_remove_task_attachment(${attachmentId}) as removed`
        .execute(tx)).rows.at(0)?.removed;
      if (!result) throw new Error('br_remove_task_attachment returned nothing');
      refuse(result.outcome);
      const sentToOpen = result.sent && !finishedStates.has(result.status);
      await audit.record(tx, {
        tenantId: session.tenantId, actorId: session.userId, action: 'task.attachment_removed', objectId: attachmentId,
        metadata: { task_id: result.task_id, reason, single_actor: true, sent_to_open_task: sentToOpen },
      });
      const { core } = await tierNames(tx, session.tenantId);
      await tell(tx, session, result.owner_id, attachmentRemovedNotice(reason, core)
        + (sentToOpen && result.owner_id === result.origin_user_id ? taskRemovedAttachmentSentNotice(core) : ''), result.task_id);
      if (sentToOpen && result.owner_id !== result.origin_user_id) {
        await tell(tx, session, result.origin_user_id, attachmentRemovedNotice(reason, core) + taskRemovedAttachmentSentNotice(core),
          result.task_id);
      }
      return { taskId: result.task_id, sentToOpen, at: result.removed_at };
    }));
    return c.json(taskRemovalRecord.parse({
      target: 'attachment', task_id: removed.taskId, attachment_id: attachmentId, reason, removed_by: session.userId,
      removed_at: new Date(removed.at).toISOString(), sent_to_open_task: removed.sentToOpen,
    }));
  });

  return routes;
}

