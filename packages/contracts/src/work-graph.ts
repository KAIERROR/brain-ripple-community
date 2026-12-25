import { z } from 'zod';
import {
  AgentId, AuditId, DecisionId, EventId, GoalId, InputAgentId, RunId, SourceId, SpaceId, TenantId, UserId, WaitId, WorkItemId,
} from './ids.ts';
import { KbSourceId } from './kb.ts';
import { dataLevel } from './policy.ts';

const title = z.string().trim().min(1).max(200);
const detail = z.string().max(16000);
const id = z.string().regex(/^[a-z]{1,16}_[A-Za-z0-9_-]{4,64}$/);
const sourceUri = z.string().trim().min(1).max(4096).pipe(z.union([
  z.url({ protocol: /^(?:http|https|mailto)$/ })
    .regex(/^(?:https?:\/\/|mailto:[^?#\s]+)[^\s\p{Cc}]*$/iu),
  TenantId, UserId, GoalId, SpaceId, WorkItemId, WaitId, DecisionId, SourceId, RunId, EventId, AuditId,
  KbSourceId,
]));
const timestamp = z.iso.datetime({ offset: true });

export const workItemTransitions = {
  open: ['in_progress', 'cancelled'],
  in_progress: ['waiting', 'in_review', 'cancelled'],
  waiting: ['in_progress', 'cancelled'],
  in_review: ['in_progress', 'done', 'cancelled'],
  done: [],
  cancelled: [],
} as const;

export const workGraph = {
  goals: {
    kind: 'goal', prefix: 'goal', initial: 'proposed', owner: 'owner_id',
    status: z.enum(['proposed', 'active', 'reassessing', 'superseded', 'stopped']),
    input: z.strictObject({ title, description: detail, owner_id: id }),
  },
  spaces: {
    kind: 'space', prefix: 'spc', initial: 'active',
    status: z.enum(['active', 'archived']),
    input: z.strictObject({ name: title, description: detail }),
  },
  'work-items': {
    kind: 'work_item', prefix: 'wi', initial: 'open', owner: 'owner_id',
    status: z.enum(['open', 'in_progress', 'waiting', 'in_review', 'done', 'cancelled']),
    input: z.strictObject({
      title, description: detail, owner_id: id, space_id: id.optional(),
      goal_id: id.optional(), due_at: timestamp.optional(),
      // Omitted: confidential. A core or inner member may name a level they read; anyone else gets 403.
      data_level: dataLevel.optional(),
    }),
  },
  waits: {
    kind: 'wait', prefix: 'wait', initial: 'waiting',
    status: z.enum(['waiting', 'resolved', 'cancelled']),
    input: z.strictObject({
      work_item_id: id, waiting_on_user_id: id.optional(),
      external_description: title.optional(), reason: detail,
    }).refine((value) => Boolean(value.waiting_on_user_id) !== Boolean(value.external_description)),
  },
  decisions: {
    kind: 'decision', prefix: 'dec', initial: 'proposed', owner: 'decided_by',
    status: z.enum(['proposed', 'decided', 'superseded', 'withdrawn']),
    input: z.strictObject({
      title, context: detail, decision: detail, decided_by: id, space_id: id.optional(),
    }),
  },
  sources: {
    kind: 'source', prefix: 'src',
    input: z.strictObject({ kind: title, uri: sourceUri, title }),
  },
  'run-records': {
    kind: 'run_record', prefix: 'run', initial: 'succeeded',
    status: z.enum(['succeeded', 'failed', 'cancelled']),
    input: z.strictObject({
      actor: id, work_item_id: id.optional(), summary: detail, result: detail,
      status: z.enum(['succeeded', 'failed', 'cancelled']),
    }),
  },
} as const;

const statusName = z.string().max(32);
export const graphStatusPatch = z.strictObject({ status: statusName, superseded_by: id.optional() });
export const graphListQuery = z.strictObject({
  status: statusName.optional(),
  owner_id: id.optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  after: id.optional(),
  claimable: z.enum(['1']).optional(),
});
export const workItemClaim = z.strictObject({ agent_id: InputAgentId.optional() });
export type WorkItemClaim = z.infer<typeof workItemClaim>;
export const graphApiError = z.strictObject({
  error: z.strictObject({
    code: z.enum(['BAD_REQUEST', 'UNAUTHORIZED', 'NOT_FOUND', 'CONFLICT', 'PAYLOAD_TOO_LARGE', 'INTERNAL']),
    message: z.string(),
    retryable: z.boolean(),
  }),
});
export type GraphErrorCode = z.infer<typeof graphApiError>['error']['code'];

// Response fields shared by the desktop, browser and API clients.
const record = {
  id,
  tenant_id: id,
  created_by: id,
  created_at: timestamp,
  updated_at: timestamp,
};

export const workItemRecord = workGraph['work-items'].input.extend({
  ...record,
  space_id: id.nullable(),
  goal_id: id.nullable(),
  due_at: timestamp.nullable(),
  status: workGraph['work-items'].status,
  claimed_by_user_id: id.nullable(),
  claimed_agent_id: AgentId.nullable(),
  claimed_at: timestamp.nullable(),
  claim_source: z.enum(['self']).nullable(),
});
export type WorkItem = z.infer<typeof workItemRecord>;

export const decisionRecord = workGraph.decisions.input.extend({
  ...record,
  space_id: id.nullable(),
  superseded_by: id.nullable(),
  status: workGraph.decisions.status,
});
export type Decision = z.infer<typeof decisionRecord>;

export const workItemPage = z.object({ items: workItemRecord.array(), next_after: id.nullable() });
export const decisionPage = z.object({ items: decisionRecord.array(), next_after: id.nullable() });
export type WorkStatus = WorkItem['status'];
export type DecisionStatus = Decision['status'];

// The workspace offers forward lifecycle actions for decisions.
export const decisionTransitions: Readonly<Record<DecisionStatus, readonly DecisionStatus[]>> = {
  proposed: ['decided', 'withdrawn'],
  decided: ['superseded', 'withdrawn'],
  superseded: [],
  withdrawn: [],
};

export const graphViewTypes = ['work_item', 'wait', 'decision', 'run_record'] as const;
export const graphViewType = z.enum(graphViewTypes);
export type GraphViewType = z.infer<typeof graphViewType>;
/** 「未結束」: the statuses that still need someone. */
export const graphUnfinishedStatuses: Record<GraphViewType, readonly string[]> = {
  work_item: ['open', 'in_progress', 'waiting', 'in_review'],
  wait: ['waiting'],
  decision: ['proposed'],
  run_record: ['failed'],
};
export const graphViewStatuses: Record<GraphViewType, z.ZodEnum> = {
  work_item: workGraph['work-items'].status,
  wait: workGraph.waits.status,
  decision: workGraph.decisions.status,
  run_record: workGraph['run-records'].status,
};
/** An opaque page cursor (the server's own; clients send back next_after as it is). */
const graphCursor = z.string().regex(/^[A-Za-z0-9_-]{8,200}$/);
export const graphViewQuery = z.strictObject({
  type: z.union([graphViewType, z.literal('all')]).default('all'),
  /** 'all', 'unfinished' (未結束; not the work item status 'open', 待接), or one status of the chosen type (a single type only). */
  status: z.string().max(32).default('all'),
  mine: z.enum(['true', 'false']).default('false').transform((value) => value === 'true'),
  limit: z.coerce.number().int().min(1).max(50).default(20),
  after: graphCursor.optional(),
}).refine((query) => query.status === 'all' || query.status === 'unfinished'
  || (query.type !== 'all' && graphViewStatuses[query.type].safeParse(query.status).success));
export const graphViewRow = z.strictObject({
  type: graphViewType,
  id,
  title: z.string(),
  status: z.string(),
  /** Work item owner, decision maker, the person waited on (null: someone outside), the run's actor. */
  owner_id: id.nullable(),
  /** A wait on someone outside the company: who. */
  owner_external: z.string().nullable(),
  created_by: id,
  /** Work items only. */
  data_level: dataLevel.nullable(),
  updated_at: timestamp,
  /** Description, decision, reason or result: the drawer's body. */
  detail: z.string(),
  /** The work item a wait or a run hangs off, when the reader can read it. */
  parent_title: z.string().nullable(),
  /** A run of an Agent task: the task, opened with the task's own permission (404 when unreadable). */
  task_id: id.nullable(),
});
export type GraphViewRow = z.infer<typeof graphViewRow>;
export const graphViewPage = z.strictObject({ items: graphViewRow.array(), total: z.number().int().min(0), next_after: graphCursor.nullable() });
export type GraphViewPage = z.infer<typeof graphViewPage>;
