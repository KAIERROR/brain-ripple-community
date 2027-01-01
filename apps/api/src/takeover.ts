import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { Audit } from './audit-port.ts';
import { channelArchivedFor } from './channel-archived.ts';
import { notify } from './chat.ts';
import type { DbSession, DbTransaction } from './db.ts';
import { auditDispatchStopped, stopDispatched } from './dispatch-stop.ts';
import { ApiError } from './http.ts';
import { retryDeadlockOnce } from './message-removal.ts';
import { readTaskRow, toTask } from './orchestration.ts';
import type { Orchestrator } from './orchestration.ts';
import { maskTasks } from './task-timeline.ts';

type TakeoverReason = 'failed' | 'bridge_offline' | 'asker_left' | 'approval_wait';
type Refusal = 'not_found' | 'not_allowed';

interface Begin {
  outcome: 'not_found' | 'not_allowed' | 'taken_over';
  task_id: string | null; asker_id: string | null; agent_id: string | null; channel_id: string | null;
  topic: string | null; entry_message_id: string | null; reason: TakeoverReason | null;
  stopped_tasks: { id: string; agent_id: string; from: string }[] | null;
  stopped_approvals: { id: string; origin_user_id: string; from: 'pending' | 'kept' }[] | null;
  stopped_decision_cards: { id: string; origin_user_id: string }[] | null;
  stopped_level_raises: { id: string; origin_user_id: string; task_id: string; from_level: 'A0' | 'A1' | 'A2';
    to_level: 'A1' | 'A2' }[] | null;
  /** A's waiting 「請你接手」 cards of the stopped tasks. */
  stopped_takeovers: { id: string; origin_user_id: string; task_id: string }[] | null;
  stopped_lines: { message_id: string; channel_id: string }[] | null;
}

/** Thrown inside the transaction so everything rolls back; the route records the refusal afterwards. */
class Refused extends Error {
  readonly code: Refusal;
  constructor(code: Refusal) {
    super('take-over refused: ' + code);
    this.code = code;
  }
}

/** The audit's object is the message pressed; a value that is no message id is refused without a record. */
const messageIdPattern = /^msg_[A-Za-z0-9_-]{4,64}$/;

/** The new task, and who asked for the old one: the caller stops what that person's stopped cards left running. */
export async function takeOver(o: Orchestrator, audit: Audit, session: DbSession, channelId: string, messageId: string) {
  if (!messageIdPattern.test(messageId)) throw new ApiError('TAKEOVER_NOT_ALLOWED');
  try {
    const done = await retryDeadlockOnce(() =>
      o.run(session, (tx) => takeOverIn(tx, o, audit, session, channelId, messageId)));
    // After commit (as the cancel route): a cloud run of the old task stops here; A's Bridge gets the old task in
    // cancel_task_ids at its next heartbeat (the task is cancelled).
    o.cloud.abort(done.stopped);
    if (done.cloudStart) o.cloud.start(session, done.cloudStart);
    return { task: done.task, askerId: done.askerId };
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    await o.run(session, (tx) => audit.record(tx, {
      tenantId: session.tenantId, actorId: session.userId, action: 'task.takeover_refused', objectId: messageId,
      metadata: { reason: error.code },
    }));
    throw new ApiError('TAKEOVER_NOT_ALLOWED');
  }
}

async function takeOverIn(tx: DbTransaction, o: Orchestrator, audit: Audit, session: DbSession, channelId: string,
  messageId: string) {
  const begun = (await sql<Begin>`select * from br_takeover_begin(${messageId},
    make_interval(secs => ${o.takeoverApprovalWaitMs / 1000}))`.execute(tx)).rows.at(0);
  if (begun?.outcome !== 'taken_over') throw new Refused(begun?.outcome === 'not_allowed' ? 'not_allowed' : 'not_found');
  const { task_id: oldId, asker_id: askerId, agent_id: agentId, topic, entry_message_id: entryId, reason } = begun;
  // The message pressed belongs to another channel than the path names: the same answer as no task at all.
  if (begun.channel_id !== channelId || !oldId || !askerId || !agentId || !topic || !entryId || !reason) {
    throw new Refused('not_found');
  }
  // br_takeover_begin holds the channel row, so it cannot become archived before this commits.
  if (await channelArchivedFor(tx, session, channelId)) throw new Refused('not_allowed');
  const stopped = begun.stopped_tasks ?? [];
  const dispatched = await stopDispatched(tx, session, o, stopped.map((task) => ({ id: task.id, origin_user_id: askerId })));
  const agents = [...new Set([agentId, ...stopped.map((item) => item.agent_id)])].sort();
  await o.lockDependents(tx, session, [], agents);

  // 4. A's @ message, re-read with B's permissions (T-5: never text from the request); removed → refused.
  const entry = (await sql<{ body: string }>`select body from messages where tenant_id = ${session.tenantId}
    and id = ${entryId} and channel_id = ${channelId} and deleted_at is null`.execute(tx)).rows.at(0);
  if (!entry) throw new Refused('not_allowed');
  const latest = (await sql<{ id: string }>`select id from messages where tenant_id = ${session.tenantId}
    and channel_id = ${channelId} and topic = ${topic} and deleted_at is null order by seq desc limit 1`.execute(tx)).rows.at(0);
  const thread = latest ? await o.channelThread(tx, session, channelId, topic, latest.id) : undefined;
  let created;
  try {
    created = await o.dispatchDirect(tx, session, {
      agentId, body: entry.body, requestId: 'req_' + randomUUID(),
      entry: { kind: 'channel', channel_id: channelId, topic, message_id: entryId },
      // A channel @ only answers (比對報告第 2 列): A0, the data level for the Agent's position, as chat.ts does.
      actionLevel: 'A0', context: { message_ids: [], source_ids: [] }, thread,
      workOrigin: 'a2a',
    });
  } catch (error) {
    // B cannot use the Agent: the same one refusal (the screen never tells why).
    if (error instanceof ApiError) throw new Refused('not_allowed');
    throw error;
  }

  // 5. The link (proves the stop and the new task are of this transaction) and the old line's new word.
  await sql`select br_takeover_link(${oldId}, ${created.id}, ${reason})`.execute(tx);
  await o.rewriteStatusMessage(tx, session, oldId, 'taken_over');

  for (const line of begun.stopped_lines ?? []) {
    await notify(tx, { tenant_id: session.tenantId, scope: 'channel', conversation_id: line.channel_id,
      kind: 'message.edited', message_id: line.message_id });
  }

  // 2, 6. Audits of what br_takeover_begin stopped (actor B), then the takeover itself.
  for (const task of stopped) {
    await audit.record(tx, {
      tenantId: session.tenantId, actorId: session.userId, action: 'task.status_changed', objectId: task.id,
      metadata: { from: task.from, to: 'cancelled' },
    });
  }
  await auditDispatchStopped(audit, tx, session, dispatched);
  for (const card of begun.stopped_approvals ?? []) {
    await o.approvalDecided(tx, session, card.id, card.origin_user_id, 'stopped', 'task_ended', card.from);
  }
  await o.levelRaisesEnded(tx, session, (begun.stopped_level_raises ?? []).map((row) => ({
    level_raise_id: row.id, origin_user_id: row.origin_user_id, task_id: row.task_id,
    from_level: row.from_level, to_level: row.to_level,
  })));
  await o.decisionCardsEnded(tx, session, (begun.stopped_decision_cards ?? []).map((row) => ({
    decision_card_id: row.id, origin_user_id: row.origin_user_id,
  })));
  await o.takeoversEnded(tx, session, (begun.stopped_takeovers ?? []).map((row) => ({
    takeover_id: row.id, origin_user_id: row.origin_user_id, task_id: row.task_id,
  })), 'task_ended');
  await audit.record(tx, {
    tenantId: session.tenantId, actorId: session.userId, action: 'task.taken_over', objectId: oldId,
    metadata: { to_task_id: created.id, reason },
  });

  // 7. A hears it: the task card refreshes, and one line in A's 幕僚 DM (written by the definer: RLS lets B write
  // only B's own staff messages). Not when A has left the workspace: the audit only.
  for (const task of stopped) await o.notice(tx, session, 'task.updated', task.id, askerId);
  for (const id of agents) await o.notice(tx, session, 'agent.status', id, askerId);
  if (reason !== 'asker_left') {
    const line = (await sql<{ id: string | null }>`select br_takeover_notice(${oldId}) as id`.execute(tx)).rows.at(0)?.id;
    if (line) {
      await notify(tx, { tenant_id: session.tenantId, scope: 'agent', conversation_id: line, kind: 'staff_message.created',
        user_id: askerId });
    }
  }

  // The response: B's new task, masked with B's permissions (T-1: nothing of A's task).
  const row = await readTaskRow(tx, session, created.id);
  if (!row) throw new Error('The new task is not readable by the colleague who took over');
  const [task] = await maskTasks(tx, session, o.access, [toTask(row, session)]);
  return {
    task, askerId, stopped: stopped.map((item) => item.id),
    cloudStart: row.runtime === 'cloud' && row.status === 'queued' ? row.id : null,
  };
}

