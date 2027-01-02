import { sql } from 'kysely';
import type { z } from 'zod';
import type { staffRequest } from '@brain-ripple/contracts/a2a';
import { defaultDataLevel } from '@brain-ripple/contracts/policy';
import { cutText } from '@brain-ripple/contracts/text';
import type { DbSession, DbTransaction } from './db.ts';
import { readRequestTasks, staffMessageSelect } from './orchestration.ts';
import type { Orchestrator, StaffMessageRow, TaskRow } from './orchestration.ts';
import { lockSent, sameContext, sentDifferently } from './sent-once.ts';
import { actionFor } from './staff.ts';
import type { StaffPlanInput } from './staff-plan.ts';

type StaffRequestInput = z.output<typeof staffRequest>;

/**
 * The request to the 幕僚 already received with this key, with every task it started itself (sent-once.ts). Undefined when
 * there is none yet: the caller stores this one with the key. 409 when it is not the same request.
 */
export async function staffRequestSent(o: Orchestrator, tx: DbTransaction, session: DbSession, key: string, input: StaffRequestInput) {
  await lockSent(tx, session, 'staff', key);
  const said = (await sql<StaffMessageRow>`${staffMessageSelect} where tenant_id = ${session.tenantId}
    and owner_id = ${session.userId} and agent_id is null and role = 'user' and client_key = ${key}`.execute(tx)).rows.at(0);
  if (!said?.request_id) return undefined;
  const tasks = await readRequestTasks(tx, session, said.request_id);
  if (said.body !== cutText(input.body, 8000) || !await sameRequest(o, tx, session, said.request_id, tasks, input)) throw sentDifferently();
  return { said, tasks };
}

/** The levels and the background, held against what is stored: the plan's own input, else the tasks the request started. */
async function sameRequest(o: Orchestrator, tx: DbTransaction, session: DbSession, requestId: string, tasks: readonly TaskRow[],
  input: StaffRequestInput) {
  const plan = (await sql<{ input: StaffPlanInput }>`select input from staff_plans where tenant_id = ${session.tenantId}
    and owner_id = ${session.userId} and request_id = ${requestId}`.execute(tx)).rows.at(0)?.input;
  if (plan) {
    return plan.action_level === (input.action_level ?? null) && plan.data_level === (input.data_level ?? null)
      && sameContext(plan.context, input.context);
  }
  // Nothing was started, so nothing says which levels or background it was sent with: only a request without any is the same.
  if (tasks.length === 0) {
    return !input.action_level && !input.data_level && sameContext(input.context, { message_ids: [], source_ids: [] });
  }
  const staffId = await o.ownStaffId(tx, session);
  const { context, references, level } = await o.resolveContext(tx, session, input.context);
  for (const task of tasks) {
    const own = task.agent_id === staffId;
    const found = own ? null : await o.access.levelOf(tx, session, task.agent_id);
    // Not an Agent the caller may use any more: what it would get now cannot be told.
    if (!own && !found) return false;
    const action = found ? actionFor(input.action_level, found.level) : input.action_level ?? 'A0';
    const data = o.dataLevelFor(input.data_level ?? defaultDataLevel(found?.row.position_tier), references, level);
    if (task.handoff.action_level !== action || task.handoff.data_level !== data
      || !sameContext(task.handoff.context, context)) return false;
  }
  return true;
}
