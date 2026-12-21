import { z } from 'zod';

import { ChannelId, UserId } from './ids.ts';
import { KbDocId } from './kb.ts';

// Asking to see one channel or one personal document. The request goes to whoever owns it, never to core members, and
// grants nothing until that owner says yes. The person who asks gets the same answers whether the channel or document
// exists or not: no name, and no "no". An owner's no is kept on the owner's side, so the request reads open until it is
// withdrawn or expires, exactly like one for something that does not exist.

const timestamp = z.iso.datetime({ offset: true });

export const AccessRequestId = z.string().regex(/^acr_[a-f0-9]{32}$/);

export const accessRequestCreate = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('channel'), target_id: ChannelId }),
  z.strictObject({ kind: z.literal('doc'), target_id: KbDocId }),
]);
export type AccessRequestCreate = z.infer<typeof accessRequestCreate>;

/** For the person who asked. */
export const accessRequestOwn = z.strictObject({
  view: z.literal('requester'),
  id: AccessRequestId,
  kind: z.enum(['channel', 'doc']),
  /** The id they sent, as sent. */
  target_id: z.string(),
  /** closed: it expired. A request the owner said no to stays open here until then. */
  state: z.enum(['open', 'granted', 'withdrawn', 'closed']),
  created_at: timestamp,
  granted_at: timestamp.nullable(),
});

/** For the owner who decides: only open requests for what they own now. */
export const accessRequestReview = z.strictObject({
  view: z.literal('owner'),
  id: AccessRequestId,
  kind: z.enum(['channel', 'doc']),
  target: z.strictObject({ id: z.string(), name: z.string() }),
  requester: z.strictObject({ id: UserId, name: z.string() }),
  created_at: timestamp,
});

export const accessRequestListQuery = z.strictObject({
  /** mine: what the caller asked for; to_me: what others ask of the caller. */
  view: z.enum(['mine', 'to_me']),
  before: AccessRequestId.optional(),
});
export const accessRequestList = z.strictObject({
  items: z.discriminatedUnion('view', [accessRequestOwn, accessRequestReview]).array().max(50),
  /** Pass as before for the next page; null on the last one. */
  next_before: AccessRequestId.nullable(),
});

/** The owner's answer. A yes is refused, and the request closed, when the person may no longer be added. */
export const accessRequestDecision = z.strictObject({ decision: z.enum(['grant', 'decline']) });
export const accessRequestDecided = z.strictObject({ id: AccessRequestId, state: z.enum(['granted', 'declined']) });

export const accessRequestApiPaths = { list: '/api/access-requests' } as const;
