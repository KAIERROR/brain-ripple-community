import { z } from 'zod';

import { AgentId, InputAgentId, TaskId, UserId } from './ids.ts';
import { actionLevel, dataLevel, defaultActionCeiling } from './policy.ts';

const timestamp = z.iso.datetime({ offset: true });

export const ScheduleId = z.string().regex(/^sch_[A-Za-z0-9_-]{1,64}$/);
export type ScheduleId = z.infer<typeof ScheduleId>;

const cronRanges = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]] as const;

/** Every field within its range: `*`, `n`, `a-b`, each optionally `/step`, joined by commas. */
export function cronFieldsValid(expression: string) {
  const fields = expression.trim().split(/\s+/);
  return fields.length === 5 && fields.every((field, index) => {
    const range = cronRanges[index];
    if (!range) return false;
    const [min, max] = range;
    return field.split(',').every((part) => {
      const match = /^(?:\*|(\d{1,2})(?:-(\d{1,2}))?)(?:\/(\d{1,2}))?$/.exec(part);
      if (!match) return false;
      const [, from, to, step] = match;
      if (step !== undefined && (Number(step) < 1 || Number(step) > max)) return false;
      if (from === undefined) return true;
      const start = Number(from);
      const end = to === undefined ? start : Number(to);
      return start >= min && end <= max && start <= end;
    });
  });
}

export type CronShape =
  | { kind: 'hourly'; minute: number }
  | { kind: 'daily'; hour: number; minute: number }
  | { kind: 'weekdays'; hour: number; minute: number }
  /** weekday: 0 (Sunday) to 6. */
  | { kind: 'weekly'; weekday: number; hour: number; minute: number }
  | { kind: 'monthly'; day: number; hour: number; minute: number };

/** The common shape a five-field cron has, or null for any other: a list, a step, a range other than `1-5` weekdays,
 *  or a field out of its range. A month without a monthly shape's day (29 to 31) has no run. */
export function cronShape(expression: string): CronShape | null {
  if (!cronFieldsValid(expression)) return null;
  const [minutes = '', hours = '', day = '', month = '', weekday = ''] = expression.trim().split(/\s+/);
  const single = /^\d{1,2}$/;
  if (!single.test(minutes) || month !== '*') return null;
  const minute = Number(minutes);
  if (hours === '*') return day === '*' && weekday === '*' ? { kind: 'hourly', minute } : null;
  if (!single.test(hours)) return null;
  const hour = Number(hours);
  if (day !== '*') return single.test(day) && weekday === '*' ? { kind: 'monthly', day: Number(day), hour, minute } : null;
  if (weekday === '*') return { kind: 'daily', hour, minute };
  if (weekday === '1-5') return { kind: 'weekdays', hour, minute };
  // Cron writes Sunday as 0 or 7.
  return /^[0-7]$/.test(weekday) ? { kind: 'weekly', weekday: Number(weekday) % 7, hour, minute } : null;
}

/** Five-field cron (minute hour day month weekday), digits, `*`, `,`, `-`, `/` only. Create and update also check
 *  each field's range (`cronFieldsValid`); reading stays lenient so one bad stored row cannot break a list. */
export const cronExpression = z.string().trim().max(400).regex(/^(?:[\d*,/-]+\s+){4}[\d*,/-]+$/);
const validTrigger = (trigger: { kind: string; cron?: string } | undefined) =>
  trigger?.kind !== 'cron' || cronFieldsValid(trigger.cron ?? '');
export const scheduleEvent = z.enum(['work_item.status_changed', 'decision.superseded', 'task.succeeded']);
export const scheduleTrigger = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('cron'), cron: cronExpression, timezone: z.string().min(1).max(64).default('Asia/Taipei') }),
  z.strictObject({
    kind: z.literal('event'), event: scheduleEvent,
    /** Optional narrowing, e.g. one work item or decision id. */
    object_id: z.string().max(80).optional(),
  }),
  z.strictObject({
    kind: z.literal('condition'),
    /** Checked every `every_minutes`; fires once when it becomes true. */
    condition: z.enum(['work_item.done', 'work_items.all_done_in_space']),
    object_id: z.string().max(80),
    every_minutes: z.int().min(5).max(1440).default(15),
  }),
  z.strictObject({ kind: z.literal('webhook') }),
]);
export type ScheduleTrigger = z.infer<typeof scheduleTrigger>;

/** When reached, the schedule turns itself off and reports once. */
export const scheduleCompletion = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('never') }),
  z.strictObject({ kind: z.literal('after_runs'), runs: z.int().min(1).max(1000) }),
  z.strictObject({ kind: z.literal('condition'), condition: z.enum(['work_item.done']), object_id: z.string().max(80) }),
]);

export const scheduleCreate = z.strictObject({
  agent_id: InputAgentId,
  title: z.string().trim().min(1).max(200),
  instructions: z.string().trim().min(1).max(8000),
  trigger: scheduleTrigger,
  completion: scheduleCompletion.default({ kind: 'never' }),
  action_level: actionLevel.default(defaultActionCeiling.schedule),
  data_level: dataLevel.default('internal'),
  enabled: z.boolean().default(true),
}).refine((input) => validTrigger(input.trigger), { path: ['trigger', 'cron'] });
export const scheduleUpdate = z.strictObject({
  title: z.string().trim().min(1).max(200).optional(),
  instructions: z.string().trim().min(1).max(8000).optional(),
  trigger: scheduleTrigger.optional(),
  completion: scheduleCompletion.optional(),
  action_level: actionLevel.optional(),
  data_level: dataLevel.optional(),
  enabled: z.boolean().optional(),
}).refine((input) => validTrigger(input.trigger), { path: ['trigger', 'cron'] });

export const scheduleRunStatus = z.enum([
  'queued', 'running', 'succeeded', 'failed',
  /** The owner's permissions (checked at this trigger) do not allow the run; the schedule is turned off. */
  'blocked_policy',
  /** The owner's Bridge is offline; runs once when it is back. */
  'waiting_owner',
]);
export const runLocation = z.enum(['owner_bridge']);
/** emergency_stop: turned off by 「停止」; only its owner turns it back on. */
export const scheduleDisabledReason = z.enum(['by_person', 'completed', 'owner_lost_access', 'emergency_stop']);
export const scheduleRun = z.object({
  id: z.string().max(80),
  schedule_id: ScheduleId,
  task_id: TaskId.nullable(),
  test: z.boolean(),
  status: scheduleRunStatus,
  location: runLocation.nullable(),
  /** Triggers merged into this run before it ended (count only; their content is not kept). */
  folded: z.number().int().nonnegative().default(0),
  started_at: timestamp,
  finished_at: timestamp.nullable(),
});
export const scheduleRecord = z.object({
  id: ScheduleId,
  owner_id: UserId,
  agent_id: AgentId,
  title: z.string(),
  instructions: z.string(),
  trigger: scheduleTrigger,
  completion: scheduleCompletion,
  action_level: actionLevel,
  data_level: dataLevel,
  enabled: z.boolean(),
  /** Why it is off (null while enabled). owner_lost_access: a trigger found the owner no longer allowed.
   *  emergency_stop: 「停止」 paused it; it stays off, and no test run starts, until its owner turns it back on. */
  disabled_reason: scheduleDisabledReason.nullable().optional(),
  /** Turned off by its completion condition (not by a person). */
  completed_at: timestamp.nullable(),
  next_run_at: timestamp.nullable(),
  last_run: scheduleRun.nullable(),
  /** Webhook triggers: whether a token exists. The token itself is never returned again. */
  has_webhook_token: z.boolean(),
  created_at: timestamp,
  updated_at: timestamp,
});
export type Schedule = z.infer<typeof scheduleRecord>;
export const scheduleList = z.object({ items: scheduleRecord.array() });
export const scheduleRunList = z.object({ items: scheduleRun.array() });
/** Shown once, right after creation or rotation. */
export const webhookTokenResult = z.object({ token: z.string().min(32), url: z.string().max(500) });

export const scheduleApiPaths = {
  list: '/api/schedules', // GET → scheduleList (mine; core also sees company agents'); POST scheduleCreate → 201 scheduleRecord
  schedule: (id: string) => `/api/schedules/${id}`, // GET → scheduleRecord; PATCH scheduleUpdate → scheduleRecord; DELETE → 204
  testRun: (id: string) => `/api/schedules/${id}/test-run`, // POST, no body → 202 scheduleRun (same policy check)
  runs: (id: string) => `/api/schedules/${id}/runs`, // GET → scheduleRunList
  webhookToken: (id: string) => `/api/schedules/${id}/webhook-token`, // POST → 201 webhookTokenResult (rotates)
  // POST, `Authorization: Bearer <token>`, any JSON ≤ 64 KiB (data, not instructions) → 202 {folded}; wrong token → 401.
  hook: (id: string) => `/api/hooks/schedules/${id}`,
} as const;

