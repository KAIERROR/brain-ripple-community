import { createHmac } from 'node:crypto';
import type { eventsRequest, eventsResponse } from '@brain-ripple/contracts/bridge';
import { sql } from 'kysely';
import { z } from 'zod';
import type { DbSession, DbTransaction } from './db.ts';
import { ApiError } from './http.ts';
import { saysMcp } from './mcp-calls.ts';
import { levelRefusal } from './orchestration.ts';
import type { ActionChecks, TaskRow } from './orchestration.ts';
import { takeoverWaiting } from './takeover-waiting.ts';

// A batch of task events a Bridge numbered (header Bridge-Batch) is carried out once. The same batch under the same
// number gets the first answer (task_event_batches, migration 234).

type EventsRequest = z.infer<typeof eventsRequest>;
type Results = z.infer<typeof eventsResponse>['results'];

export interface EventBatch { id: string; bridgeId: string; fingerprint: string }
interface Answered { results: Results; recent: boolean }

/** One fixed line each: no company, task, number or text of the batch. */
export const batchMismatchLog = {
  content: '[orchestration] refused a batch of task events: its number was used for other content',
  bridge: '[orchestration] refused a batch of task events: its number was used by another Bridge',
} as const;

/** The batch's number, or null for a batch without one, which is carried out each time it comes. */
export function eventBatch(header: string | undefined, key: string, session: DbSession, taskId: string, bridgeId: string,
  request: EventsRequest): EventBatch | null {
  if (header === undefined) return null;
  const id = z.uuid().safeParse(header);
  if (!id.success) throw new ApiError('BAD_REQUEST');
  // The answer to an Agent message can hold facts of a work item, so it is never kept.
  if (request.events.some((event) => event.type === 'agent_ask' || event.type === 'agent_message')) return null;
  return { id: id.data, bridgeId, fingerprint: createHmac('sha256', key)
    .update(JSON.stringify(['task event batch v1', session.tenantId, taskId, request])).digest('hex') };
}

/** The first answer to this batch, null when it is new, or how it differs from the batch its number was used for. */
export async function answeredBatch(tx: DbTransaction, session: DbSession, taskId: string,
  batch: EventBatch): Promise<Answered | 'content' | 'bridge' | null> {
  const row = (await sql<{ bridge_id: string; fingerprint: string; results: Results; recent: boolean }>`
    select bridge_id, fingerprint, results, created_at > clock_timestamp() - interval '10 minutes' as recent
    from task_event_batches where tenant_id = ${session.tenantId} and task_id = ${taskId} and batch_id = ${batch.id}`
    .execute(tx)).rows.at(0);
  if (!row) return null;
  if (row.bridge_id !== batch.bridgeId) return 'bridge';
  if (row.fingerprint !== batch.fingerprint) return 'content';
  return { results: row.results, recent: row.recent };
}

/** Kept in the transaction that carries the batch out: both are stored, or neither. */
export async function keepBatch(tx: DbTransaction, session: DbSession, taskId: string, batch: EventBatch, results: Results) {
  await sql`insert into task_event_batches (tenant_id, task_id, batch_id, bridge_id, fingerprint, results)
    values (${session.tenantId}, ${taskId}, ${batch.id}, ${batch.bridgeId}, ${batch.fingerprint}, ${JSON.stringify(results)}::jsonb)`
    .execute(tx);
}

/**
 * The first answer as it is given again. Only an action's 'allowed' is asked again, and it can only become 'denied':
 * a Computer Use step's and an MCP call's always does, as what let it through may be gone; any other action's does unless
 * the task still runs, the first answer is recent and the asker may still have it done (`checks`, asked for this try).
 * Writes nothing.
 */
export async function answerAgain(tx: DbTransaction, session: DbSession, row: TaskRow, first: Answered,
  events: EventsRequest['events'], checks: ReadonlyMap<number, ActionChecks>): Promise<Results> {
  const out: Results = [];
  for (const result of first.results) {
    const event = events[result.index];
    if (event.type !== 'action_request' || result.outcome !== 'allowed') {
      out.push(result);
      continue;
    }
    if (event.computer_use !== undefined || saysMcp(event)) {
      const waiting = await takeoverWaiting(tx, session, row.id);
      out.push({ index: result.index, outcome: 'denied', ...(waiting && { reason: 'takeover_waiting' as const }) });
      continue;
    }
    const asked = checks.get(result.index);
    const refused = asked ? levelRefusal(row, event.level, asked) : 'level';
    const stands = row.status === 'running' && first.recent && refused === null;
    out.push(stands ? result : { index: result.index, outcome: 'denied',
      ...(refused === 'cap_exceeded' && { reason: refused }) });
  }
  return out;
}

/** The handed-over tasks of this answer that still wait for the cloud runner: the first try may have ended before it started them. */
export async function cloudTasksLeft(tx: DbTransaction, session: DbSession, results: Results) {
  const ids = results.flatMap((result) => result.task_id ?? []);
  if (ids.length === 0) return [];
  return (await sql<{ id: string }>`select id from agent_tasks where tenant_id = ${session.tenantId} and id = any(${ids}::text[])
    and runtime = 'cloud' and status = 'queued' order by id`.execute(tx)).rows.map((row) => row.id);
}
