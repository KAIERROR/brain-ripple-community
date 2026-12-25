import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { DispatchStatus } from '@brain-ripple/contracts/dispatch';
import type { Audit } from './audit-port.ts';
import { asUser } from './db.ts';
import type { DbSession, DbTransaction } from './db.ts';
import { notifyDispatchEvent } from './dispatch-notify.ts';
import type { StaffWriter } from './notifications.ts';

export interface StoppedDispatch { id: string; status: DispatchStatus }
interface StoppedCard extends StoppedDispatch { assignee_kind: 'user' | 'agent'; assignee_id: string }

/**
 * Stops them as each task's asker, the card's origin: the database lets that person end a card, not who pressed stop.
 * Each executor hears of it as of any stopped card (dispatch-notify.ts). `session` is who pressed stop: the notice
 * skips that person, not the asker, so an asker whose own card an admin stopped is told.
 */
export async function stopDispatched(tx: DbTransaction, session: DbSession, staff: StaffWriter,
  tasks: readonly { id: string; origin_user_id: string }[]) {
  const { tenantId, userId: pressedBy } = session;
  const stopped: StoppedDispatch[] = [];
  for (const asker of [...new Set(tasks.map((task) => task.origin_user_id))].sort()) {
    const ids = tasks.filter((task) => task.origin_user_id === asker).map((task) => task.id);
    await asUser(tx, asker, async () => {
      const rows = (await sql<StoppedCard>`with open as (select id, status from dispatch_cards where tenant_id = ${tenantId}
            and parent_task_id = any(${ids}::text[]) and origin_user_id = ${asker} and status not in ('done', 'stopped') order by id for update)
          update dispatch_cards c set status = 'stopped' from open where c.tenant_id = ${tenantId} and c.id = open.id
          returning c.id, open.status, c.assignee_kind, c.assignee_id`.execute(tx)).rows
        // RETURNING keeps no order.
        .sort((a, b) => a.id < b.id ? -1 : 1);
      for (const row of rows) {
        const eventId = 'dce_' + randomUUID();
        await sql`insert into dispatch_card_events (id, tenant_id, card_id, type, actor_kind, actor_id, note)
          values (${eventId}, ${tenantId}, ${row.id}, 'stopped', 'user', ${asker}, '派出這張卡的工作已停止。')`.execute(tx);
        await notifyDispatchEvent(tx, { tenantId, userId: asker }, staff, row.id,
          { eventId, type: 'stopped', actor: { kind: 'user', id: pressedBy }, before: row });
      }
      stopped.push(...rows);
    });
  }
  return stopped;
}

/**
 * A card that had not started yet and was stopped with the stop (br_stop_waiting_card_batch). `more`, the same for every
 * card of a batch: the batch was full and other cards may still have to stop.
 */
export interface WaitingCard {
  card_id: string; origin_user_id: string; previous_status: DispatchStatus; transfer_withdrawn: boolean; more: boolean;
}

/**
 * Stops one batch of the cards in the stop's scope that wait for a confirmation or would get an Agent's task now, as the
 * database, which sets how many a batch has. None stopped: none is left.
 */
export async function stopWaitingCards(tx: DbTransaction, everyone: boolean) {
  return (await sql<WaitingCard>`select card_id, origin_user_id, previous_status, transfer_withdrawn, more
    from br_stop_waiting_card_batch(${everyone})`.execute(tx)).rows;
}

/** Whether cards may still have to stop after this batch. */
export const cardsMayBeLeft = (batch: readonly WaitingCard[]) => batch.some((card) => card.more);

/**
 * One record per card, with its status before the stop, and one more for a transfer request withdrawn with it. Never
 * `upstream`, also when the same stop ended the work that dispatched the card: the card stopped because it had not started,
 * as its event says, and that work has its own task.status_changed record in the same transaction.
 */
export async function auditWaitingStopped(audit: Audit, tx: DbTransaction, session: DbSession, cards: readonly WaitingCard[]) {
  for (const card of cards) {
    await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'dispatch.stopped', objectId: card.card_id,
      metadata: { status: card.previous_status } });
    if (card.transfer_withdrawn) {
      await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'dispatch.transfer_withdrawn',
        objectId: card.card_id, metadata: { status: 'transfer_pending', stopped: true } });
    }
  }
}

export async function auditDispatchStopped(audit: Audit, tx: DbTransaction, session: DbSession, stopped: readonly StoppedDispatch[]) {
  for (const card of stopped) {
    await audit.record(tx, { tenantId: session.tenantId, actorId: session.userId, action: 'dispatch.stopped', objectId: card.id,
      metadata: { status: card.status, upstream: true } });
  }
}

