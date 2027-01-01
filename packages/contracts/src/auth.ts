import { z } from 'zod';

import { TenantId, UserId } from './ids.ts';
import { myPermissions, tier } from './members.ts';

// Project only the fields needed by the UI from the better-auth session response.
export const sessionView = z.object({
  user: z.object({ id: UserId, name: z.string() }),
  session: z.object({ activeOrganizationId: TenantId.nullish() }),
}).nullable();
export const googleRedirect = z.object({ url: z.url({ protocol: /^https?$/ }) });
export type SessionUser = NonNullable<z.infer<typeof sessionView>>['user'];

export const tenantRole = z.enum(['owner', 'admin', 'member']);
export const meView = z.object({
  user_id: UserId, tenant_id: TenantId, tenant_role: tenantRole,
  tier: tier.optional(),
  permissions: myPermissions.optional(),
  /** The company's name as stored; shown above the sidebar. */
  tenant_name: z.string().optional(),
});
export type Me = z.infer<typeof meView>;

export const joinNoticeVersion = '2026-12-22-draft-5';
// GET /api/notice → joinNoticeView. accepted: the caller accepted this version during their current membership.
export const joinNoticeView = z.object({
  version: z.string().min(1).max(40),
  accepted: z.boolean(),
  /** When the caller accepted this version; null when not yet (or accepted without a record, dev fixture only). */
  accepted_at: z.iso.datetime({ offset: true }).nullable(),
});
export type JoinNotice = z.infer<typeof joinNoticeView>;
// POST /api/notice/acceptance joinNoticeAccept → 200 joinNoticeView. 409 CONFLICT when `version` is not the
// current one (the page was opened before the text changed: reload and read it again). Accepting twice is fine.
export const joinNoticeAccept = z.strictObject({ version: z.string().min(1).max(40) });
export const joinNoticePaths = { notice: '/api/notice', accept: '/api/notice/acceptance' } as const;
export const joinNoticeRequired = 'NOTICE_REQUIRED';

