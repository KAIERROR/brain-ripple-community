import { z } from 'zod';

import { ChannelId, UserId } from './ids.ts';
import { tier } from './members.ts';
import { dataLevel } from './policy.ts';

// Asking to raise somebody's tier (or their own), with a comment thread. A request grants nothing: a core member
// applies it, adds the person to one channel instead, or declines, and the server checks everything again then.

const timestamp = z.iso.datetime({ offset: true });

export const MemberRequestId = z.string().regex(/^mcr_[a-f0-9]{32}$/);
export const MemberRequestCommentId = z.string().regex(/^mcc_[a-f0-9]{32}$/);
export const memberRequestCommentMax = 2000;

/** outer may ask for themselves (inner); inner for themselves (core) or for somebody else (any of these). */
export const memberRequestTier = z.enum(['core', 'inner', 'outer']);
export const memberRequestCreate = z.strictObject({ subject_id: UserId, to_tier: memberRequestTier });

export const memberRequestCommentCreate = z.strictObject({
  body: z.string().trim().min(1).max(memberRequestCommentMax).refine((value) => !value.includes('\0'), 'no NUL characters'),
});

/** What the person deciding saw. If what the decision depends on changed, it is refused and nobody's tier or channel changes; a request whose facts changed is closed. */
export const memberRequestApply = z.discriminatedUnion('choice', [
  z.strictObject({ choice: z.literal('tier'), expected_tier: tier, to_tier: memberRequestTier }),
  z.strictObject({
    choice: z.literal('channel'), expected_tier: tier, channel_id: ChannelId,
    preview_version: z.string().regex(/^[a-f0-9]{64}$/),
  }),
]);
export type MemberRequestApply = z.infer<typeof memberRequestApply>;

const person = z.strictObject({ id: UserId, name: z.string() });
const reviewedPerson = person.extend({ email: z.string() });

/** For core members. */
export const memberRequestReview = z.strictObject({
  view: z.literal('reviewer'),
  id: MemberRequestId,
  subject: reviewedPerson,
  requester: reviewedPerson,
  from_tier: tier,
  /** null when the person has left the workspace. */
  current_tier: tier.nullable(),
  to_tier: memberRequestTier,
  status: z.enum(['open', 'applied', 'declined', 'withdrawn', 'expired', 'void']),
  outcome: z.enum(['tier', 'channel']).nullable(),
  created_at: timestamp,
  decided_at: timestamp.nullable(),
  decided_by: UserId.nullable(),
  /** Set while the caller put it off ("decide later"); other core members do not see that. */
  snoozed_until: timestamp.nullable(),
  /** Always true: say so next to the comment box. */
  comments_visible_to_requester: z.literal(true),
});

/** For the person who asked: nobody's tier or email, and not who decided. */
export const memberRequestOwn = z.strictObject({
  view: z.literal('requester'),
  id: MemberRequestId,
  subject: person,
  to_tier: memberRequestTier,
  /** channel_added only when they asked for themselves; every other ending without a new tier is closed. */
  state: z.enum(['open', 'tier_changed', 'channel_added', 'closed']),
  created_at: timestamp,
  decided_at: timestamp.nullable(),
});

export const memberRequestView = z.discriminatedUnion('view', [memberRequestReview, memberRequestOwn]);
export type MemberRequestView = z.infer<typeof memberRequestView>;

export const memberRequestListQuery = z.strictObject({
  before: MemberRequestId.optional(),
  /** open leaves out what the caller put off. */
  state: z.enum(['open', 'closed']).optional(),
});
export const memberRequestList = z.strictObject({
  items: memberRequestView.array().max(50),
  /** Pass as before for the next page; null on the last one. */
  next_before: MemberRequestId.nullable(),
});

export const memberRequestComment = z.strictObject({
  id: MemberRequestCommentId,
  author: person,
  /** Empty once removed. */
  body: z.string(),
  created_at: timestamp,
  removed: z.boolean(),
  /** Removed by a core member, not by the person who wrote it. */
  removed_by_reviewer: z.boolean(),
});
export const memberRequestDetail = z.strictObject({ request: memberRequestView, comments: memberRequestComment.array() });

/** What the person would see in that channel. The version covers all of it and their tier now. */
export const memberRequestChannelPreview = z.strictObject({
  channel: z.strictObject({
    id: ChannelId, name: z.string(), visibility: z.enum(['public', 'private']), data_level: dataLevel,
  }),
  has_messages: z.boolean(),
  has_files: z.boolean(),
  /** Knowledge folders tied to the channel. */
  folders: z.string().array(),
  has_shared_docs: z.boolean(),
  preview_version: z.string().regex(/^[a-f0-9]{64}$/),
});

export const memberRequestSnooze = z.strictObject({ snoozed_until: timestamp });

export const memberRequestApiPaths = { list: '/api/member-requests' } as const;
