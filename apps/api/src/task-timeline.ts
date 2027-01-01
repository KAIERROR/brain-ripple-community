import { sql } from 'kysely';
import {
  approvalDetailMax, hiddenAgentId, hiddenTaskInstructions, hiddenTaskTitle, hiddenUserId, taskTimeline,
} from '@brain-ripple/contracts/a2a';
import type { AgentTask, Approval, TaskStatus, TaskTimelineEntry, TaskTimelineParty } from '@brain-ripple/contracts/a2a';
import { maxHops } from '@brain-ripple/contracts/policy';
import { paymentAction } from '@brain-ripple/contracts/takeover-payment';
import { cutText } from '@brain-ripple/contracts/text';
import { agentIdsIn, agentRefs, currentAgentNames, hideAgentsOnly, openingAgentName, redactAgents } from './agents.ts';
import type { AgentAccess } from './agents.ts';
import type { DbSession, DbTransaction } from './db.ts';
import { isMcpAction } from './takeover-waiting.ts';

interface Row {
  id: string; agent_id: string; origin_user_id: string; status: TaskStatus; summary: string | null; created_at: Date; finished_at: Date | null;
  hop: number; parent_task_id: string | null; chain: { kind: 'user' | 'agent'; id: string }[];
}

const columns = sql`t.id, t.agent_id, t.origin_user_id, t.status, t.summary, t.created_at, t.finished_at, h.hop, h.parent_task_id,
  h.body->'chain' as chain`;
const from = sql`agent_tasks t join handoffs h on h.tenant_id = t.tenant_id and h.id = t.handoff_id`;

/** The first sentence of a summary, at most 120 characters. */
export function firstSentence(text: string | null) {
  const flat = text?.replace(/\s+/g, ' ').trim();
  if (!flat) return null;
  const end = /[。！？!?]/.exec(flat);
  const sentence = end ? flat.slice(0, end.index + 1) : flat;
  return sentence.length > 120 ? cutText(sentence, 119) + '…' : sentence;
}

/** null when the task is not the caller's to read (unknown, someone else's, another workspace's). */
export async function readTimeline(tx: DbTransaction, session: DbSession, access: AgentAccess, taskId: string) {
  const one = async (id: string) => (await sql<Row>`select ${columns} from ${from}
    where t.tenant_id = ${session.tenantId} and t.id = ${id}`.execute(tx)).rows.at(0);
  const current = await one(taskId);
  if (current?.origin_user_id !== session.userId) return null;
  // Up the chain to its first task (a hop never goes past maxHops), then everything below the task.
  const above: Row[] = [];
  for (let parent = current.parent_task_id; parent && above.length < maxHops; ) {
    const row = await one(parent);
    if (!row) break;
    above.unshift(row);
    parent = row.parent_task_id;
  }
  const below = (await sql<Row>`with recursive below as (
      select t.id, 1 as depth from ${from} where t.tenant_id = ${session.tenantId} and h.parent_task_id = ${taskId}
      union all
      select t.id, below.depth + 1 from ${from} join below on h.parent_task_id = below.id
        where t.tenant_id = ${session.tenantId} and below.depth < ${maxHops}
    )
    select ${columns} from ${from} join below on below.id = t.id
    where t.tenant_id = ${session.tenantId} order by t.created_at, t.id`.execute(tx)).rows;

  // Depth first: parents before children, siblings oldest first.
  const ordered: Row[] = [...above, current];
  const children = new Map<string, Row[]>();
  for (const row of below) {
    if (!row.parent_task_id) continue;
    children.set(row.parent_task_id, [...(children.get(row.parent_task_id) ?? []), row]);
  }
  const walk = (id: string) => {
    for (const child of children.get(id) ?? []) {
      ordered.push(child);
      walk(child.id);
    }
  };
  walk(current.id);

  const refs = agentRefs(ordered.map((row) => row.summary ?? ''));
  for (const row of ordered) for (const link of row.chain) if (link.kind === 'agent') refs.ids.add(link.id);
  const visible = await access.visibleIds(tx, session, [...refs.ids]);
  const hiddenNames = await access.hiddenNames(tx, session, refs, visible);
  const party = (link: { kind: 'user' | 'agent'; id: string } | undefined): TaskTimelineParty => {
    if (link?.kind === 'user') return link.id === session.userId ? { kind: 'user', id: link.id } : { kind: 'member' };
    if (link?.kind === 'agent' && visible.has(link.id)) return { kind: 'agent', id: link.id };
    return { kind: 'hidden' };
  };
  const items = ordered.slice(0, 100).map((row): TaskTimelineEntry => {
    const shown = visible.has(row.agent_id);
    const redacted = shown && row.summary ? redactAgents(row.summary, visible, hiddenNames) : null;
    return {
      task_id: shown ? row.id : null,
      hop: row.hop,
      from: party(row.chain.at(-2)),
      to: shown ? { kind: 'agent', id: row.agent_id } : { kind: 'hidden' },
      status: row.status,
      created_at: row.created_at.toISOString(),
      finished_at: row.finished_at ? row.finished_at.toISOString() : null,
      summary: firstSentence(redacted),
      current: row.id === current.id,
    };
  });
  return taskTimeline.parse({ task_id: current.id, items });
}

export function maskTask(task: AgentTask, visible: ReadonlySet<string>, hiddenNames: readonly string[], me: string): AgentTask {
  const text = <T extends string | null | undefined>(value: T): T =>
    (typeof value === 'string' ? redactAgents(value, visible, hiddenNames) : value) as T;
  const agent = (id: string) => visible.has(id) ? id : hiddenAgentId;
  const { entry } = task.handoff;
  const handoff = {
    ...task.handoff,
    chain: task.handoff.chain.map((link) => link.kind === 'agent' ? { kind: link.kind, id: agent(link.id) }
      : { kind: link.kind, id: link.id === me ? link.id : hiddenUserId }),
    to_agent_id: agent(task.handoff.to_agent_id),
    ...(entry && { entry: entry.kind === 'agent_dm' ? { ...entry, agent_id: agent(entry.agent_id) } : entry }),
    task: { ...task.handoff.task, title: text(task.handoff.task.title), instructions: text(task.handoff.task.instructions),
      expected_output: text(task.handoff.task.expected_output) },
  };
  if (visible.has(task.agent_id)) {
    return { ...task, handoff, summary: text(task.summary), result: text(task.result),
      error_message: text(task.error_message), progress: text(task.progress) };
  }
  const kept = { ...task };
  delete kept.action_level_chosen;
  delete kept.skill_id;
  return {
    ...kept, hidden: true, agent_id: hiddenAgentId,
    handoff: task.handoff.hop > 1
      ? { ...handoff, task: { ...handoff.task, title: hiddenTaskTitle, instructions: hiddenTaskInstructions, expected_output: '' } }
      : handoff,
    executor: { runtime: task.executor.runtime, bridge_id: null, engine: null, account: null, model_used: null },
    summary: null, result: null, error_message: null, run_record_id: null,
    ...(task.progress !== undefined && { progress: null }),
    ...(task.started_at !== undefined && { started_at: null, last_step_at: null }),
  };
}

/**
 * When the Agent of each task last reported a step, in one read. A Bridge's step has its bridge_id and a cloud run's has no
 * seq; the step the server adds itself (Orchestrator.channelArchivedNote) has a seq and no bridge_id, and does not count.
 * How a step goes on is stored as a row of type step too (payload.type step_state), and does not count either.
 */
async function lastSteps(tx: DbTransaction, session: DbSession, ids: readonly string[]) {
  if (ids.length === 0) return new Map<string, string | null>();
  const rows = (await sql<{ id: string; at: Date | null }>`select k.id, (select e.created_at from task_events e
      where e.tenant_id = ${session.tenantId} and e.task_id = k.id and e.type = 'step'
        and (e.payload ? 'bridge_id' or e.seq is null)
        and e.payload->>'type' is distinct from 'step_state'
      order by e.id desc limit 1) as at from unnest(${ids}::text[]) k(id)`.execute(tx)).rows;
  return new Map(rows.map((row) => [row.id, row.at ? row.at.toISOString() : null]));
}

/** maskTask for several tasks, reading the asker's Agents once; a task with a start (toTask) gets its last step's time. */
export async function maskTasks(tx: DbTransaction, session: DbSession, access: AgentAccess, tasks: AgentTask[]) {
  const refs = agentRefs(tasks.flatMap((task) => [task.summary ?? '', task.result ?? '', task.error_message ?? '',
    task.progress ?? '', task.handoff.task.title, task.handoff.task.instructions, task.handoff.task.expected_output]));
  for (const task of tasks) {
    refs.ids.add(task.agent_id);
    refs.ids.add(task.handoff.to_agent_id);
    for (const link of task.handoff.chain) if (link.kind === 'agent') refs.ids.add(link.id);
    if (task.handoff.entry?.kind === 'agent_dm') refs.ids.add(task.handoff.entry.agent_id);
  }
  const visible = await access.visibleIds(tx, session, [...refs.ids]);
  const hiddenNames = await access.hiddenNames(tx, session, refs, visible);
  const steps = await lastSteps(tx, session, tasks.filter((task) => task.started_at && visible.has(task.agent_id)).map((task) => task.id));
  return tasks.map((task) => maskTask(task.started_at === undefined ? task : { ...task, last_step_at: steps.get(task.id) ?? null },
    visible, hiddenNames, session.userId));
}

/** Whether the caller may use the Agent of this task, asked about this one; the steps of the task are read only then. */
export async function showsTaskAgent(tx: DbTransaction, session: DbSession, access: AgentAccess, task: Pick<AgentTask, 'agent_id'>) {
  return await access.levelOf(tx, session, task.agent_id) !== null;
}

const only = (hidden: ReadonlyMap<string, string>, ids: ReadonlySet<string>) => new Map([...hidden].filter(([id]) => ids.has(id)));

const approvalActionMax = 200; // the contract's (approval.action)
/**
 * A card's words for its reader. @Agent can be longer than the name it stands for, and one card over the contract's
 * limits makes the whole list unreadable: that card says ◇ instead, never longer than what it hides.
 */
function cardWords({ action, detail }: Approval, visible: ReadonlySet<string>, hidden: ReadonlyMap<string, string>) {
  // These two the server puts together itself, and the page tells the kind of card by them.
  const isCode = action === paymentAction || isMcpAction(action);
  const words = (mark?: string) => ({
    action: isCode ? action : hideAgentsOnly(action, visible, hidden, mark),
    detail: hideAgentsOnly(detail, visible, hidden, mark),
  });
  const shown = words();
  if (shown.action.length > approvalActionMax || shown.detail.length > approvalDetailMax) return words('◇');
  return shown;
}

/** Each card is read by itself: an Agent only another card refers to changes nothing on it. */
export async function maskApprovals(tx: DbTransaction, session: DbSession, access: AgentAccess, approvals: Approval[]) {
  const cards = approvals.map((approval) =>
    ({ approval, ids: agentIdsIn([approval.action, approval.detail]).add(approval.agent_id) }));
  const all = [...new Set(cards.flatMap(({ ids }) => [...ids]))];
  const visible = await access.visibleIds(tx, session, all);
  const hidden = await access.hiddenAgents(tx, all, visible);
  return cards.map(({ approval, ids }): Approval => visible.has(approval.agent_id)
    ? { ...approval, ...cardWords(approval, visible, only(hidden, ids)) }
    : { ...approval, hidden: true, agent_id: hiddenAgentId, action: hiddenTaskTitle, detail: hiddenTaskInstructions,
      ...(approval.kind && { computer_use: null, bridge_id: null }),
      decided_by: approval.decided_by === null || approval.decided_by === session.userId ? approval.decided_by : hiddenUserId });
}

type HideWords = (text: string, max?: number) => string;

/**
 * Decision and takeover cards for their reader. `change` names once the fields an Agent wrote for the card, each with the
 * contract's limit where it has one; every other field stays as it is. Each card is read by itself, as an approval card is,
 * and one that @Agent makes too long says ◇ instead in all its fields.
 */
export async function maskAgentCards<T extends { agent_id: string }>(tx: DbTransaction, session: DbSession, access: AgentAccess,
  cards: T[], change: (card: T, hide: HideWords) => T) {
  const read = cards.map((card) => {
    const texts: string[] = [];
    change(card, (text) => { texts.push(text); return text; });
    return { card, ids: agentIdsIn(texts).add(card.agent_id) };
  });
  const all = [...new Set(read.flatMap(({ ids }) => [...ids]))];
  const visible = await access.visibleIds(tx, session, all);
  const hidden = await access.hiddenAgents(tx, all, visible);
  return read.map(({ card, ids }) => {
    const own = only(hidden, ids);
    const words = (mark?: string) => {
      const long: string[] = [];
      const shown = change(card, (text, max = Infinity) => {
        const next = hideAgentsOnly(text, visible, own, mark);
        if (next.length > max) long.push(next);
        return next;
      });
      return { shown, fits: long.length === 0 };
    };
    const { shown, fits } = words();
    return fits ? shown : words('◇').shown;
  });
}

/** A message about a card (`approval_id`: the one that asks, and later ones) is read as the card is; any other as before. */
export async function maskStaffMessages<T extends { body: string; approval_id?: string | null | undefined }>(tx: DbTransaction,
  session: DbSession, access: AgentAccess, messages: T[], also: readonly string[] = []) {
  const refs = agentRefs(messages.map((message) => message.body));
  for (const id of also) refs.ids.add(id);
  const cardIds = (message: T) => new Set([...agentIdsIn([message.body]), ...also]);
  const all = new Set([...refs.ids, ...messages.flatMap((message) => message.approval_id ? [...cardIds(message)] : [])]);
  if (all.size === 0) return messages;
  const names = await access.visibleNames(tx, session, [...all]);
  const visible = new Set(names.keys());
  const hidden = await access.hiddenAgents(tx, all, visible);
  const hiddenNames = await access.hiddenNames(tx, session, refs, visible);
  return messages.map((message) => {
    if (message.approval_id) {
      const body = hideAgentsOnly(message.body, visible, only(hidden, cardIds(message)));
      return { ...message, body: openingAgentName(body, names) };
    }
    return { ...message, body: redactAgents(currentAgentNames(message.body, names), visible, hiddenNames) };
  });
}

