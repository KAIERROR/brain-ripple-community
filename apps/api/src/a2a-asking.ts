import { sql } from 'kysely';
import { AgentId } from '@brain-ripple/contracts';
import { askableAgentsMax } from '@brain-ripple/contracts/bridge';
import type { BridgeTaskA2a } from '@brain-ripple/contracts/bridge';
import { useAllows } from '@brain-ripple/contracts/policy';
import { cutText } from '@brain-ripple/contracts/text';
import type { DbSession, DbTransaction } from './db.ts';
import type { A2aTargetResult, Orchestrator, TaskRow } from './orchestration.ts';

/** Why a task may not ask other Agents, for the server only: askRefusalReason is what is said and recorded. */
export type AskRefusal = 'switch_off' | 'origin' | 'work_origin' | 'handed_on' | 'entry' | 'entry_message' | 'guest'
  | 'paused' | 'bridge';

/** What askRefusal reads of a task. */
export type AskingTask = Pick<TaskRow, 'agent_id' | 'origin_user_id' | 'origin' | 'work_origin'>
  & { handoff: Pick<TaskRow['handoff'], 'entry' | 'parent_task_id'> };

/**
 * May this task ask other Agents? The one check behind the claim (role ask), every question sent and an approved question,
 * whether or not the channel lets Agents speak by themselves. An allow list: only the work a person started themself, by
 * their own message in a channel without a guest, on their own Bridge (bridgeId: the one that runs the task). Any other
 * value, a missing one and a value this server does not know refuse. Null: it may ask.
 */
export async function askRefusal(o: Pick<Orchestrator, 'agentQuestions'>, tx: DbTransaction, session: DbSession,
  task: AskingTask, bridgeId: string | null): Promise<AskRefusal | null> {
  if (!o.agentQuestions) return 'switch_off';
  if (task.origin !== 'person') return 'origin';
  if (task.work_origin !== 'channel') return 'work_origin';
  if (task.handoff.parent_task_id !== null) return 'handed_on';
  const entry = task.handoff.entry;
  if (entry?.kind !== 'channel') return 'entry';
  const now = (await sql<{ started: boolean; guest: boolean; paused: boolean; own_bridge: boolean }>`select
      exists (select from messages m where m.tenant_id = ${session.tenantId} and m.channel_id = ${entry.channel_id}
        and m.id = ${entry.message_id}
        and m.kind = 'user' and m.author_id = ${task.origin_user_id}
        and m.deleted_at is null) as started,
      br_channel_has_guest(${entry.channel_id}) as guest,
      coalesce((select a.paused from br_a2a_target(${task.agent_id}, ${entry.channel_id}) a), true) as paused,
      exists (select from bridges b where b.tenant_id = ${session.tenantId} and b.id = ${bridgeId}
        and b.owner_id = ${task.origin_user_id}
        and b.revoked_at is null) as own_bridge`.execute(tx)).rows.at(0);
  if (!now?.started) return 'entry_message';
  if (now.guest) return 'guest';
  if (now.paused) return 'paused';
  if (!now.own_bridge) return 'bridge';
  return null;
}

/** The reason the Bridge, the approver and the audit get: a guest and a pause as before, everything else 'permission'. */
export function askRefusalReason(refusal: AskRefusal): 'guest_present' | 'agent_paused' | 'permission' {
  if (refusal === 'guest') return 'guest_present';
  return refusal === 'paused' ? 'agent_paused' : 'permission';
}

/** How many of the asked Agents, each counted once, a posted question did not reach. Never which ones, and never why. */
export function refusedCount(asked: readonly string[], targets: readonly A2aTargetResult[]) {
  const reached = new Set(targets.filter((target) => target.decision === 'allowed').map((target) => target.agent_id));
  return [...new Set(asked)].filter((id) => !reached.has(id)).length;
}

interface AskableAgent { id: string; name: string }
const nameMax = 60;
const byId = (a: AskableAgent, b: AskableAgent) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

/**
 * The Agents a task of this channel is told of, at most askableAgentsMax: the asker's own, then the company's the asker
 * may use, then other people's personal Agents that spoke in this channel themselves (an Agent message the asker reads),
 * each group in id order and cut after that. Whether an Agent takes questions, is paused or has quota left is not looked
 * at, so the list says nothing of it: the send decides. A task that was given something not open to the whole company
 * gets its asker's own Agents only (limitedToOwn). Names are cut to the contract's length: one too long would refuse the
 * whole claim.
 */
async function askableAgents(o: Orchestrator, tx: DbTransaction, session: DbSession, task: TaskRow, channelId: string) {
  const usable = await o.access.usable(tx, session);
  const own = usable.filter((agent) => agent.kind !== 'team');
  const company = usable.filter((agent) => agent.kind === 'team' && useAllows(agent.my_use, 'A2'));
  const others = (await sql<AskableAgent>`select a.id, a.name
    from (select distinct m.agent_id from messages m where m.tenant_id = ${session.tenantId}
      and m.channel_id = ${channelId} and m.deleted_at is null
      and m.kind = 'agent_message') spoke
    cross join lateral br_a2a_target(spoke.agent_id, ${channelId}) a
    where a.owner_id <> ${task.origin_user_id}
      and a.kind = 'personal'`.execute(tx)).rows;
  const agents: AskableAgent[] = [];
  for (const group of [own, company, others] as const) {
    for (const { id, name } of [...group].sort(byId)) {
      if (agents.length >= askableAgentsMax) return agents;
      if (id === task.agent_id) continue;
      if (!AgentId.safeParse(id).success) continue;
      if (await o.limitedToOwn(tx, session, task, [id])) continue;
      agents.push({ id, name: cutText(name, nameMax) });
    }
  }
  return agents;
}

/**
 * bridgeTask.a2a for this claim, or undefined: none. Call it after the claim's last write to the task: what the task was
 * given is read again here, since some of those writes reach the database only and not `task`. A task that had this
 * computer's files, or was given words of such a run, gets none at all, for a question or an answer would put their
 * content in the channel. Nothing says why it is missing or why the list is short.
 */
export async function claimedA2a(o: Orchestrator, tx: DbTransaction, session: DbSession, task: TaskRow, bridgeId: string):
  Promise<BridgeTaskA2a | undefined> {
  const marks = (await sql<{ limited_touched: boolean; local_touched: boolean; local_notes_read: boolean }>`
    select limited_touched, local_touched, local_notes_read from agent_tasks
    where tenant_id = ${session.tenantId} and id = ${task.id}`.execute(tx)).rows.at(0);
  if (!marks) return undefined;
  Object.assign(task, marks);
  if (task.local_touched || task.local_notes_read) return undefined;
  if (task.origin === 'a2a') return { role: await o.mergedGroup(tx, session, task.id) ? 'merged' : 'reply' };
  const refusal = await askRefusal(o, tx, session, task, bridgeId);
  const entry = task.handoff.entry;
  if (refusal !== null || entry?.kind !== 'channel') return undefined;
  const agents = await askableAgents(o, tx, session, task, entry.channel_id);
  return agents.length > 0 ? { role: 'ask', agents } : undefined;
}
