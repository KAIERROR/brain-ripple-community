import { randomUUID } from 'node:crypto';
import { Hono } from 'hono';
import { sql } from 'kysely';

import { notificationListQuery, notificationPage, notificationRules } from '@brain-ripple/contracts/notifications';
import type {
  NotificationCategory, NotificationKind, NotificationObjectType, NotificationRule,
} from '@brain-ripple/contracts/notifications';

import type { DbSession, DbTransaction, openDb } from './db.ts';
import { withSession } from './db.ts';
import { ApiError } from './http.ts';

type Db = ReturnType<typeof openDb>;

/** A person's event (userId) or the system's (null: withSystemTenant, the overdue job only). */
export interface NotifySession { tenantId: string; userId: string | null }

/** What writes the 幕僚 message (Orchestrator.staffSay), as the recipient. */
export interface StaffWriter {
  staffSay(tx: DbTransaction, session: DbSession, role: 'user' | 'staff', body: string,
    refs: { notification_id?: string },
    options: { id?: string; digest?: { counts: { kind: NotificationKind; count: number }[]; more: number } }): Promise<unknown>;
}

export interface NotificationInput {
  kind: NotificationKind;
  object_type: NotificationObjectType;
  object_id: string;
  /** People only (an Agent is no member and gets nothing); the rule's own route. */
  recipients: readonly string[];
  /** The rule's secondary recipients (§3.1 「同上」 rows: digest only). */
  secondary?: readonly string[];
  /** Which time of this kind on this object (§6); '' when there is only one. */
  occurrence?: string;
}

/** The fixed sentences (§3.2 初稿, product design polishes them): never a title, reason or content. */
const sentences: Record<NotificationKind, string | null> = {
  'dispatch.created': '有一張派工卡要你回應。',
  'dispatch.returned': '有一張派工卡被退回了，要你處理。',
  'dispatch.return_asked_origin': '有一張派工卡要你決定怎麼處理。',
  'dispatch.transfer_requested': '有一張派工卡要你決定能否轉交。',
  'dispatch.transfer_asked_origin': '有一張派工卡要你決定能否轉交。',
  'dispatch.transfer_decided': null,
  'dispatch.transfer_approved': '有一張派工卡轉交給你，要你回應。',
  'dispatch.submitted': '有一張派工卡要你驗收。',
  'dispatch.redo': '有一張派工卡退回修改，要你處理。',
  'dispatch.redo_twice': '有一件工作同一步卡住兩次了，請看一下。',
  'dispatch.done': '你參與的一張派工卡已完成。',
  'dispatch.auto_accepted': '你參與的一張派工卡已完成。',
  'dispatch.stopped': '你參與的一張派工卡已停止。',
  'dispatch.overdue': '有一張派工卡逾期了，要你處理。',
  'dispatch.overdue_origin': null,
  'dispatch.cap_streak': '自動派工連續幾天碰到上限，請看一下。',
  'card.approval': null,
  'card.decision': null,
  'card.level_raise': null,
  'task.stuck_twice': '有一件工作同一步卡住兩次了，請看一下。',
  'task.taken_over': '你交辦的一件工作已由別人接手。',
  'mention.other_conversation': '有人在另一個對話提到你。',
  'schedule.completed': null,
  'schedule.needs_person': null,
  'schedule.failed_twice': null,
};

export function notificationSentence(kind: NotificationKind) {
  const sentence = sentences[kind];
  if (!sentence) throw new Error('No sentence for notification kind ' + kind);
  return sentence;
}

/**
 * §3.2: writes the notifications of one event. Returns the records written (a repeat of the same event, a recipient
 * who left the workspace or an Agent: none). An unknown kind, a schedule's kind or a secondary list the rule has no
 * route for throws: a program error. Refused by the database (42501) when the caller or a recipient is not a party.
 */
export async function sendNotification(tx: DbTransaction, session: NotifySession, staff: StaffWriter,
  input: NotificationInput): Promise<{ recipient_id: string; id: string }[]> {
  const rule = (notificationRules as Record<string, NotificationRule | undefined>)[input.kind];
  if (!rule) throw new Error('Unknown notification kind ' + input.kind);
  if (rule.sentBy) throw new Error('A schedule sends ' + input.kind + ' itself');
  if (rule.delivery === 'card') return [];
  if (input.secondary?.length && !rule.secondary) throw new Error(input.kind + ' has no secondary recipients');
  const routes: { recipient: string; category: NotificationCategory; delivery: 'now' | 'digest' }[] = [];
  const seen = new Set<string>();
  for (const recipient of input.recipients) {
    if (seen.has(recipient)) continue;
    seen.add(recipient);
    routes.push({ recipient, category: rule.category, delivery: rule.delivery });
  }
  for (const recipient of input.secondary ?? []) {
    if (seen.has(recipient) || !rule.secondary) continue;
    seen.add(recipient);
    routes.push({ recipient, ...rule.secondary });
  }
  const written: { recipient_id: string; id: string }[] = [];
  const definer = session.userId === null ? sql`br_notify_system` : sql`br_notify`;
  for (const route of routes) {
    const messageId = route.delivery === 'now' ? 'stm_' + randomUUID() : null;
    const id = (await sql<{ id: string | null }>`select ${definer}(${route.recipient}, ${input.kind}, ${route.category},
        ${route.delivery}, ${input.object_type}, ${input.object_id}, ${input.occurrence ?? ''}, ${messageId}) as id`
      .execute(tx)).rows[0]?.id ?? null;
    if (!id) continue;
    written.push({ recipient_id: route.recipient, id });
    if (!messageId) continue;
    // As the recipient (members.ts notifyPeople): the 幕僚 message is theirs; back to the caller right after.
    await sql`select set_config('app.user_id', ${route.recipient}, true)`.execute(tx);
    try {
      await staff.staffSay(tx, { tenantId: session.tenantId, userId: route.recipient }, 'staff',
        notificationSentence(input.kind), { notification_id: id }, { id: messageId });
    } finally {
      await sql`select set_config('app.user_id', ${session.userId ?? ''}, true)`.execute(tx);
    }
  }
  return written;
}

/** §7: GET /api/notifications?after=&limit= — the caller's own records (RLS), newest first, ids and kinds only. */
export function notificationRoutes(db: Db) {
  const routes = new Hono<{ Variables: { session: DbSession } }>();
  routes.get('/notifications', async (c) => {
    const session = c.get('session');
    const query = notificationListQuery.safeParse(c.req.query());
    if (!query.success) throw new ApiError('BAD_REQUEST');
    const { after, limit } = query.data;
    const page = await withSession(db, session, async (tx) => {
      if (after) {
        const found = (await sql<{ id: string }>`select id from notifications
          where tenant_id = ${session.tenantId} and recipient_id = ${session.userId} and id = ${after}`.execute(tx)).rows.length;
        if (!found) throw new ApiError('NOT_FOUND');
      }
      // The cursor's time is compared in the database: a JS Date keeps milliseconds only, and records of the same
      // millisecond (microseconds apart) would be skipped.
      const rows = (await sql<{ id: string; kind: string; category: string; object_type: string; object_id: string; created_at: Date }>`
        select id, kind, category, object_type, object_id, created_at from notifications
        where tenant_id = ${session.tenantId} and recipient_id = ${session.userId}
          ${after ? sql`and (created_at, id) < (select c.created_at, c.id from notifications c
            where c.tenant_id = ${session.tenantId} and c.recipient_id = ${session.userId} and c.id = ${after})` : sql``}
        order by created_at desc, id desc limit ${limit + 1}`.execute(tx)).rows;
      const items = rows.slice(0, limit).map((row) => ({ ...row, created_at: row.created_at.toISOString() }));
      return { items, next_after: rows.length > limit ? items.at(-1)?.id ?? null : null };
    });
    return c.json(notificationPage.parse(page));
  });
  return routes;
}
