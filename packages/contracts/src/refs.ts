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

/**
 * 404 when the author is not in the conversation. Documents the author cannot read are left out.
 * The answer is one yes or no for each document.
 */
export const refShareCheck = z.strictObject({
  conversation: refConversation,
  doc_ids: KbDocId.array().min(1).max(refShareMaxDocs)
    .refine((ids) => new Set(ids).size === ids.length, { message: 'duplicate doc' }),
});
export const refShareCheckResult = z.object({
  items: z.object({ doc_id: KbDocId, someone_cannot_read: z.boolean() }).array(),
});
export type RefShareCheckResult = z.infer<typeof refShareCheckResult>;

export const refShare = z.strictObject({ conversation: refConversation, doc_id: KbDocId });
/** someone_cannot_read: someone in the conversation was left out, as their tier does not reach the document's data level. */
export const refShareResult = z.object({ someone_cannot_read: z.boolean() });
export type RefShareResult = z.infer<typeof refShareResult>;
export const refSomeoneCannotReadLabel = '這裡有人讀不到這份文件';

/** The path of a share to take back (refPaths.revoke). */
export const refShareRevoke = z.strictObject({ doc_id: KbDocId, user_id: UserId });
export type RefShareRevoke = z.infer<typeof refShareRevoke>;
/**
 * The same answer with or without a share to take back.
 * still_in_frontmatter: the document's own frontmatter names the person, so a later sync that reads the file again may
 * share it again.
 */
export const refShareRevokeResult = z.object({ still_in_frontmatter: z.boolean() });
export type RefShareRevokeResult = z.infer<typeof refShareRevokeResult>;

export const refPaths = {
  search: '/api/refs/search', // GET refSearchQuery → refSearchResult
  shareCheck: '/api/refs/share-check', // POST refShareCheck → refShareCheckResult; 404 not in the conversation
  share: '/api/refs/share', // POST refShare → refShareResult; 404 no such sent @ or document; 403 not the owner
  // DELETE → refShareRevokeResult, also with no share to take back; 404 not the owner's personal document (or none)
  revoke: (input: RefShareRevoke) => '/api/kb/docs/' + input.doc_id + '/shares/' + input.user_id,
} as const;

