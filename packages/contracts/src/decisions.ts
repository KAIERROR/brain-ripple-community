import { z } from 'zod';

import { DecisionId, SpaceId } from './ids.ts';
import { decisionRecord } from './work-graph.ts';

const timestamp = z.iso.datetime({ offset: true });

export const decisionView = decisionRecord.extend({
  decided_at: timestamp.nullable().optional(),
  /** The decision this one replaced (the older one's superseded_by is this id). */
  supersedes: z.string().nullable().optional(),
});
export type DecisionView = z.infer<typeof decisionView>;

export const decisionListQuery = z.strictObject({
  /** current (default): proposed and decided only. history: every status. */
  view: z.enum(['current', 'history']).default('current'),
  space_id: SpaceId.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  after: z.string().max(80).optional(),
});
export const decisionViewPage = z.object({ items: decisionView.array(), next_after: z.string().nullable() });

export const decisionChainLink = z.union([
  z.object({ hidden: z.literal(false), decision: decisionView }),
  z.object({ hidden: z.literal(true) }),
]);
export const decisionDetail = z.object({
  decision: decisionView,
  /** Oldest first, ending just before this decision. */
  replaced: decisionChainLink.array().max(50),
  /** Newest last, starting just after this decision. Empty when it is current. */
  replaced_by: decisionChainLink.array().max(50),
});
export type DecisionDetail = z.infer<typeof decisionDetail>;

export const decisionApiPaths = {
  list: '/api/decision-views', // GET decisionListQuery → decisionViewPage
  detail: (id: string) => `/api/decision-views/${id}`, // GET → decisionDetail (404 without access)
} as const;
export { DecisionId };
