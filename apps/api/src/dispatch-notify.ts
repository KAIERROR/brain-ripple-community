import { randomUUID } from 'node:crypto';
import { sql } from 'kysely';
import type { DispatchEventType, DispatchStatus } from '@brain-ripple/contracts/dispatch';
import type { NotificationKind } from '@brain-ripple/contracts/notifications';
import type { DbSession, DbTransaction } from './db.ts';
import { sendNotification } from './notifications.ts';
import type { StaffWriter } from './notifications.ts';

interface CardNow {
  dispatcher_kind: 'user' | 'agent'; dispatcher_id: string; assignee_kind: 'user' | 'agent'; assignee_id: string;
  origin_user_id: string; reviewer_kind: 'user' | 'agent' | null; reviewer_id: string | null;
}

export interface DispatchNotice {
  /** The card event's id: the occurrence, so a second event of the same kind on the card notifies again. */
  eventId: string;
  type: DispatchEventType;
  /** Who acted: a person (the session's user, or who pressed stop on the work above) or the Agent whose rule decided. */
  actor: { kind: 'user' | 'agent'; id: string };
  /** The card before the change: its executor (a transfer's requester and original executor) and its status. */
  before: { assignee_kind: 'user' | 'agent'; assignee_id: string; status: DispatchStatus };
}

const person = (kind: 'user' | 'agent', id: string) => kind === 'user' ? [id] : [];

/**
 * Who hears of one event (spec §3.1): `recipients` on the rule's own route, `secondary` on its digest route. Null: the
 * event notifies nobody (accepted, withdrawn, a capped dispatch waiting for its asker). `redos`: how often the card was
 * sent back, this event included. `actorToo`: the route that tells the person who acted as well.
 */
export function dispatchRecipients(type: DispatchEventType, card: CardNow, before: DispatchNotice['before'], redos = 0):
  { kind: NotificationKind; recipients: string[]; secondary?: string[]; actorToo?: 'recipients' | 'secondary' } | null {
  // The person above the card: its dispatcher when a person, else the asker the dispatching Agent works for (Q2).
  const above = card.dispatcher_kind === 'user' ? card.dispatcher_id : card.origin_user_id;
  switch (type) {
    case 'created': case 'confirmed': case 'redispatched':
      return { kind: 'dispatch.created', recipients: person(card.assignee_kind, card.assignee_id) };
    case 'returned':
      return { kind: 'dispatch.returned', recipients: [above] };
    case 'transfer_requested':
      // B5: a person dispatcher decides. B6: the asker decides for an Agent; the requester waits (digest).
      return card.dispatcher_kind === 'user'
        ? { kind: 'dispatch.transfer_requested', recipients: [card.dispatcher_id] }
        : { kind: 'dispatch.transfer_asked_origin', recipients: [card.origin_user_id],
          secondary: person(before.assignee_kind, before.assignee_id), actorToo: 'secondary' };
    case 'transfer_approved':
      // B8: the new executor now; the original executor and the person above in the digest.
      return { kind: 'dispatch.transfer_approved', recipients: person(card.assignee_kind, card.assignee_id),
        secondary: [...person(before.assignee_kind, before.assignee_id), above] };
    case 'transfer_rejected':
      return { kind: 'dispatch.transfer_decided', recipients: person(before.assignee_kind, before.assignee_id) };
    case 'submitted': case 'review_asked_origin':
      // B11: who has to accept it (migration 104): the dispatcher, or the asker when the dispatcher is the executor or
      // the executor's own Agent. An Agent that leaves its review to the asker makes the asker the reviewer.
      return { kind: 'dispatch.submitted',
        recipients: card.reviewer_kind && card.reviewer_id ? person(card.reviewer_kind, card.reviewer_id) : [] };
    case 'redo':
      // B13: the executor. The second time on one card (§3.3) it is stuck: the executor and the person above, who may be
      // the one who sent it back and is told all the same.
      return redos === 2
        ? { kind: 'dispatch.redo_twice', recipients: [...new Set([...person(card.assignee_kind, card.assignee_id), above])],
          actorToo: 'recipients' }
        : { kind: 'dispatch.redo', recipients: person(card.assignee_kind, card.assignee_id) };
    case 'reviewed':
      return { kind: 'dispatch.done', recipients: person(card.assignee_kind, card.assignee_id) };
    case 'stopped':
      return before.status === 'needs_confirm' ? null
        : { kind: 'dispatch.stopped', recipients: person(card.assignee_kind, card.assignee_id) };
    // auto_accepted is the 72-hour job's own (dispatch-auto-accept.ts), never a person's event. self_completed: only the
    // asker would hear, and they are the one who acted.
    case 'accepted': case 'transfer_withdrawn': case 'needs_confirm': case 'cap_blocked': case 'auto_accepted':
    case 'self_completed':
      return null;
  }
}

const notPartyMessage = 'recipient is not a party';

export async function notifyDispatchEvent(tx: DbTransaction, session: DbSession, staff: StaffWriter, cardId: string,
  notice: DispatchNotice) {
  const card = (await sql<CardNow>`select dispatcher_kind, dispatcher_id, assignee_kind, assignee_id, origin_user_id,
      reviewer_kind, reviewer_id
    from dispatch_cards where tenant_id = ${session.tenantId} and id = ${cardId}`.execute(tx)).rows.at(0);
  if (!card) return;
  const redos = notice.type === 'redo' ? (await sql<{ redos: number }>`select count(*)::int as redos from dispatch_card_events
    where tenant_id = ${session.tenantId} and card_id = ${cardId} and type = 'redo'`.execute(tx)).rows[0].redos : 0;
  const route = dispatchRecipients(notice.type, card, notice.before, redos);
  if (!route) return;
  const actor = notice.actor.kind === 'user' ? notice.actor.id : null;
  const sends: { recipient: string; secondary: boolean }[] = [];
  for (const recipient of route.recipients) {
    if (recipient !== actor || route.actorToo === 'recipients') sends.push({ recipient, secondary: false });
  }
  for (const recipient of route.secondary ?? []) {
    if ((recipient !== actor || route.actorToo === 'secondary') && !sends.some((send) => send.recipient === recipient)) {
      sends.push({ recipient, secondary: true });
    }
  }
  for (const send of sends) {
    // One savepoint per recipient: a recipient who is no longer a party is skipped, nothing else of the event undone.
    const savepoint = sql.raw('dispatch_notify_' + randomUUID().replaceAll('-', ''));
    await sql`savepoint ${savepoint}`.execute(tx);
    try {
      await sendNotification(tx, session, staff, {
        kind: route.kind, object_type: 'dispatch_card', object_id: cardId, occurrence: notice.eventId,
        recipients: send.secondary ? [] : [send.recipient], ...(send.secondary && { secondary: [send.recipient] }),
      });
      await sql`release savepoint ${savepoint}`.execute(tx);
    } catch (error) {
      const refused = error instanceof Error && 'code' in error && error.code === '42501' && error.message.includes(notPartyMessage);
      if (!refused) throw error;
      await sql`rollback to savepoint ${savepoint}`.execute(tx);
      await sql`release savepoint ${savepoint}`.execute(tx);
    }
  }
}

