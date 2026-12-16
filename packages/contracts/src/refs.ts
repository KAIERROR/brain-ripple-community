import { z } from 'zod';

import { ChannelId, DecisionId, DmId, UserId, WorkItemId } from './ids.ts';
import { KbDocId } from './kb.ts';

export const refMaxPerMessage = 10;
export const refSearchMax = 20;
export const refShareMaxDocs = 10;

export const refType = z.enum(['work', 'decision', 'doc']);
export type RefType = z.infer<typeof refType>;

export const refInput = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('work'), id: WorkItemId }),
  z.strictObject({ type: z.literal('decision'), id: DecisionId }),
  z.strictObject({ type: z.literal('doc'), id: KbDocId }),
]);
export type RefInput = z.infer<typeof refInput>;
export const refInputs = refInput.array().max(refMaxPerMessage)
  .refine((refs) => new Set(refs.map((ref) => `${ref.type}:${ref.id}`)).size === refs.length, { message: 'duplicate ref' });

/** status: the work item's or decision's status; null for documents. */
export const messageRef = z.discriminatedUnion('visible', [
  z.object({ visible: z.literal(true), type: refType, id: z.string(), title: z.string(), status: z.string().nullable() }),
  z.object({ visible: z.literal(false), type: refType, id: z.null() }),
]);
export type MessageRef = z.infer<typeof messageRef>;
export const refHiddenLabel = '你沒有權限查看這個項目';

export const refSearchQuery = z.strictObject({
  q: z.string().trim().min(1).max(100),
  type: refType.optional(),
});
export const refSearchHit = z.object({ type: refType, id: z.string(), title: z.string(), status: z.string().nullable() });
export const refSearchResult = z.object({ items: refSearchHit.array().max(refSearchMax) });
export type RefSearchResult = z.infer<typeof refSearchResult>;

export const refConversation = z.discriminatedUnion('scope', [
  z.strictObject({ scope: z.literal('channel'), id: ChannelId }),
  z.strictObject({ scope: z.literal('dm'), id: DmId }),
]);
export type RefConversation = z.infer<typeof refConversation>;

/** 404 when the author is not in the conversation. Documents the author cannot read are left out. */
export const refShareCheck = z.strictObject({
  conversation: refConversation,
  doc_ids: KbDocId.array().min(1).max(refShareMaxDocs)
    .refine((ids) => new Set(ids).size === ids.length, { message: 'duplicate doc' }),
});
export const refShareCheckResult = z.object({
  items: z.object({ doc_id: KbDocId, missing_count: z.int().min(0), member_ids: UserId.array() }).array(),
});
export type RefShareCheckResult = z.infer<typeof refShareCheckResult>;

export const refShare = z.strictObject({ conversation: refConversation, doc_id: KbDocId });
/** skipped: members whose tier is below the document's data level; they were not shared with. */
export const refShareResult = z.object({ shared: z.int().min(0), skipped: z.int().min(0) });
export type RefShareResult = z.infer<typeof refShareResult>;
export const refShareSkippedLabel = (skipped: number) => `有 ${String(skipped)} 位的職等不夠，沒有分享給他們`;

/** The path of a share to take back (refPaths.revoke). */
export const refShareRevoke = z.strictObject({ doc_id: KbDocId, user_id: UserId });
export type RefShareRevoke = z.infer<typeof refShareRevoke>;
/** revoked: share rows removed (one per person and document, whether the sync or an @ made it). */
export const refShareRevokeResult = z.object({ revoked: z.int().min(1), still_in_frontmatter: z.boolean() });
export type RefShareRevokeResult = z.infer<typeof refShareRevokeResult>;

export const refPaths = {
  search: '/api/refs/search', // GET refSearchQuery → refSearchResult
  shareCheck: '/api/refs/share-check', // POST refShareCheck → refShareCheckResult; 404 not in the conversation
  share: '/api/refs/share', // POST refShare → refShareResult; 404 no such sent @ or document; 403 not the owner
  // DELETE → refShareRevokeResult; 204 no share to take back; 404 not the owner's personal document (or none)
  revoke: (input: RefShareRevoke) => '/api/kb/docs/' + input.doc_id + '/shares/' + input.user_id,
} as const;
