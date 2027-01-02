import assert from 'node:assert/strict';
import { bridgeBatchHeader, eventsResponse } from '@brain-ripple/contracts/bridge';
import type { BridgeEvent } from '@brain-ripple/contracts/bridge';
import { sql } from 'kysely';
import { admin, base, people, tenantId, call } from './dm-world.ts';
import type { Who } from './dm-world.ts';

/** A running task and the Bridge that claimed it. */
export interface Running { token: string; bridgeId: string; id: string }

/** One batch as a Bridge sends it: again with the same number and the same events when no answer came. */
export const batchRequest = (on: Pick<Running, 'token'>, number: string, list: BridgeEvent[]) => ({
  method: 'POST', headers: { authorization: 'Bearer ' + on.token, 'content-type': 'application/json', [bridgeBatchHeader]: number },
  body: JSON.stringify({ events: list }),
});

export async function sendBatch(on: Pick<Running, 'token' | 'id'>, number: string, list: BridgeEvent[]) {
  const response = await fetch('http://' + base + '/api/bridge/tasks/' + on.id + '/events', batchRequest(on, number, list));
  const json: unknown = await response.json();
  return { status: response.status, json };
}

/** The results of a batch the service took. */
export async function numbered(on: Pick<Running, 'token' | 'id'>, number: string, list: BridgeEvent[]) {
  const { status, json } = await sendBatch(on, number, list);
  assert.equal(status, 200, JSON.stringify(json));
  return eventsResponse.parse(json).results;
}

/** How many answers are kept for this task. */
export const kept = async (taskId: string) => (await sql<{ n: number }>`select count(*)::int as n from task_event_batches
  where tenant_id = ${tenantId} and task_id = ${taskId}`.execute(admin)).rows[0].n;

/** Every card of this task that asks for an approval. */
export const approvalsOf = async (taskId: string) => (await sql<{ n: number }>`select count(*)::int as n from approvals
  where tenant_id = ${tenantId} and task_id = ${taskId}`.execute(admin)).rows[0].n;

/**
 * Ends what this person still has open, so that no later test claims it, and moves the end 11 seconds back: a cancelled
 * task that used the computer holds up a new claim for 10 seconds.
 */
export async function endAll(who: Who) {
  const { rows } = await sql<{ id: string }>`select id from agent_tasks where tenant_id = ${tenantId}
    and origin_user_id = ${people[who].id} and finished_at is null`.execute(admin);
  for (const { id } of rows) await call(who, '/tasks/' + id + '/cancel', {});
  await sql`update agent_tasks set finished_at = finished_at - interval '11 seconds' where tenant_id = ${tenantId}
    and id = any(${rows.map((row) => row.id)}::text[]) and finished_at is not null`.execute(admin);
}
