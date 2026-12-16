import { z } from 'zod';

import { NotificationId } from './ids.ts';

const timestamp = z.iso.datetime({ offset: true });

/** done 完成 · needs_person 需要人決定 · stuck_twice 同一步連續卡住兩次 · info 只進摘要. */
export const notificationCategory = z.enum(['done', 'needs_person', 'stuck_twice', 'info']);
export type NotificationCategory = z.infer<typeof notificationCategory>;
export const notificationDelivery = z.enum(['now', 'card', 'digest']);
export type NotificationDelivery = z.infer<typeof notificationDelivery>;
export const notificationObjectType = z.enum(['dispatch_card', 'task', 'approval', 'decision', 'level_raise', 'message']);
export type NotificationObjectType = z.infer<typeof notificationObjectType>;

/** `now` only for the three categories a person acts on or must know at once; `info` only in the digest (§3.1). */
export type NotificationRoute =
  | { readonly category: 'done' | 'needs_person' | 'stuck_twice'; readonly delivery: 'now' }
  | { readonly category: 'needs_person'; readonly delivery: 'card' }
  | { readonly category: NotificationCategory; readonly delivery: 'digest' };

export type NotificationRule = NotificationRoute & {
  /** The other recipients of the same event (§3.1 「同上」 rows): digest only. */
  readonly secondary?: { readonly category: NotificationCategory; readonly delivery: 'digest' };
  readonly sentBy?: 'schedule';
};

export const notificationRules = {
  'dispatch.created': { category: 'needs_person', delivery: 'now' },
  'dispatch.returned': { category: 'needs_person', delivery: 'now' },
  'dispatch.return_asked_origin': { category: 'needs_person', delivery: 'now' },
  'dispatch.transfer_requested': { category: 'needs_person', delivery: 'now' },
  // Secondary: the person who asked for the transfer.
  'dispatch.transfer_asked_origin': { category: 'needs_person', delivery: 'now', secondary: { category: 'info', delivery: 'digest' } },
  'dispatch.transfer_decided': { category: 'info', delivery: 'digest' },
  // Secondary: the previous executor and the person above.
  'dispatch.transfer_approved': { category: 'needs_person', delivery: 'now', secondary: { category: 'info', delivery: 'digest' } },
  'dispatch.submitted': { category: 'needs_person', delivery: 'now' },
  'dispatch.redo': { category: 'needs_person', delivery: 'now' },
  'dispatch.redo_twice': { category: 'stuck_twice', delivery: 'now' },
  'dispatch.done': { category: 'done', delivery: 'now' },
  'dispatch.auto_accepted': { category: 'done', delivery: 'now' },
  'dispatch.stopped': { category: 'done', delivery: 'now' },
  'dispatch.overdue': { category: 'needs_person', delivery: 'now' },
  'dispatch.overdue_origin': { category: 'info', delivery: 'digest' },
  'dispatch.cap_streak': { category: 'needs_person', delivery: 'now' },
  'card.approval': { category: 'needs_person', delivery: 'card' },
  'card.decision': { category: 'needs_person', delivery: 'card' },
  'card.level_raise': { category: 'needs_person', delivery: 'card' },
  'task.stuck_twice': { category: 'stuck_twice', delivery: 'now' },
  'task.taken_over': { category: 'done', delivery: 'now' },
  // Q5: one per conversation per 10 minutes (occurrence = conversation id + floor(epoch/600)).
  'mention.other_conversation': { category: 'needs_person', delivery: 'now' },
  'schedule.completed': { category: 'done', delivery: 'now', sentBy: 'schedule' },
  'schedule.needs_person': { category: 'needs_person', delivery: 'now', sentBy: 'schedule' },
  'schedule.failed_twice': { category: 'stuck_twice', delivery: 'now', sentBy: 'schedule' },
} as const satisfies Record<string, NotificationRule>;

export type NotificationKind = keyof typeof notificationRules;
export const notificationKinds = Object.keys(notificationRules) as NotificationKind[];
export const storedNotificationKinds = notificationKinds.filter((kind) => {
  const rule: NotificationRule = notificationRules[kind];
  return rule.delivery !== 'card' && rule.sentBy === undefined;
});
export const notificationKind = z.enum(notificationKinds as [NotificationKind, ...NotificationKind[]]);

/** GET /api/notifications: the caller's own, newest first; `after` is the last id of the previous page. */
export const notificationListQuery = z.strictObject({
  after: NotificationId.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
export const notificationRecord = z.object({
  id: NotificationId,
  kind: notificationKind,
  category: notificationCategory,
  object_type: notificationObjectType,
  object_id: z.string(),
  created_at: timestamp,
});
export type NotificationRecord = z.infer<typeof notificationRecord>;
export const notificationPage = z.object({ items: notificationRecord.array(), next_after: NotificationId.nullable() });
export type NotificationPage = z.infer<typeof notificationPage>;
